const pool = require("../../../../config/database");
const crypto = require("crypto");
const notificationTriggers = require("../notifications/notification.trigger");
const sellerPaymentModal = require("../payments/seller_payment.modal");
const { createDelhiveryOrder } = require("../delhivery/delhivery.controller");
const { cancelShipment } = require("../../../../services/delhivery.service");
const { default: axios } = require("axios");
const { error } = require("console");
const { success } = require("../response");


const generateOrderNumber = () => {
    const timestamp = Date.now();
    const random = Math.floor(1000 + Math.random() * 9000);
    return `ORD-${timestamp}-${random}`;
};


exports.buyNow = async ({ product_id, variant_id, quantity }, data) => {
    try {
        const productRes = await pool.query(
            `
            SELECT 
                p.id, p.title, p.base_price, p.image_url, p.seller_id, p.stock, p.status, p.height, p.length, p.width, p.weight,
                u.status as seller_status, u.pincode, u.delhivery_pickup_address_id, u.delhivery_pickup_code
            FROM public.products p
            LEFT JOIN public.users u ON u.id = p.seller_id
            WHERE p.id = $1
            `,
            [product_id]
        );


        if (productRes.rows.length === 0) {
            throw new Error("Product not found");
        }

        const product = productRes.rows[0];

        const isValidProduct = product.status === 'active' || product.status === 'true' || product.status === true;

        if (!isValidProduct) {
            throw new Error("Product is not available for purchase");
        }

        if (product.seller_status !== 'active') {
            throw new Error("Seller is currently inactive");
        }

        let price = Number(product.base_price);
        let stock = Number(product.stock);
        let title = product.title;

        if (variant_id) {
            const variantRes = await pool.query(
                `SELECT * FROM public.product_variants WHERE id = $1 AND product_id = $2`,
                [variant_id, product_id]
            );

            if (variantRes.rows.length === 0) {
                throw new Error("Product variant not found");
            }

            const variant = variantRes.rows[0];
            price = Number(variant.final_price || variant.price);
            stock = Number(variant.stock);
        }

        if (stock < quantity) {
            throw new Error("Insufficient stock");
        }

        const subtotal = price * quantity;
        const delivery = subtotal >= 499 ? 0 : 49;
        const total = subtotal + delivery;

        return {
            items: [
                {
                    product_id,
                    seller_id: product?.seller_id,
                    pincode: product?.pincode,
                    image_url: product?.image_url,
                    variant_id: variant_id || null,
                    title,
                    price,
                    quantity,
                    total: subtotal,
                    length: product.length,
                    width: product.width,
                    height: product.height,
                    weight: product.weight,
                    delhivery_pickup_address_id: product?.delhivery_pickup_address_id,
                    delhivery_pickup_code: product.delhivery_pickup_code
                }
            ],
            subtotal,
            delivery,
            total
        };
    } catch (error) {
        throw error;
    }
};


exports.createOrderFromCart = async ({
    user_id,
    address_id,
    payment_method,
    notes = null,
    created_by = null,
    modified_by = null,
    payment_order_id,
    discount_percentage = 0,
    discount_amount = 0,
    payment_id,
    payment_signature,
    items = null // Buy Now
}, data) => {
    const client = await pool.connect();
    const createdOrders = [];
    const shipmentJobs = [];
    try {
        await client.query("BEGIN");

        let cartItems = [];

        // ============================================================
        // 1. GET CART ITEMS / BUY NOW ITEMS
        // ============================================================

        if (items && items.length > 0) {
            // BUY NOW FLOW
            for (const item of items) {
                const productRes = await client.query(
                    `
                    SELECT
                        p.id AS product_id,
                        p.title,
                        p.description,
                        p.base_price,
                        p.brand,
                        p.category,
                        p.tag,
                        p.image_url,
                        p.seller_id,
                        p.stock AS product_stock,
                        p.tax_percentage,
                        v.id AS variant_id,
                        v.color AS variant_color,
                        v.size AS variant_size,
                        v.final_price,
                        v.stock AS variant_stock
                    FROM public.products p
                    LEFT JOIN public.product_variants v
                        ON v.id = $2
                    WHERE p.id = $1
                    `,
                    [item.product_id, item.variant_id]
                );

                if (productRes.rows.length === 0) {
                    throw new Error(
                        `Product not found: ${item.product_id}`
                    );
                }

                const row = productRes.rows[0];

                cartItems.push({
                    ...row,
                    total_quantity: Number(item.quantity || 0),
                    variant_id: item.variant_id || null,
                    stock: item.variant_id
                        ? row.variant_stock
                        : row.product_stock
                });
            }
        } else {
            // NORMAL CART FLOW
            const cartRes = await client.query(
                `
                SELECT
                    c.id,
                    c.user_id,
                    c.product_id,
                    c.variant_id,
                    c.total_quantity,
                    c.amount,
                    p.title,
                    p.description,
                    p.base_price,
                    p.brand,
                    p.category,
                    p.tag,
                    p.image_url,
                    p.seller_id,
                    p.stock AS product_stock,
                    p.tax_percentage,
                    v.color AS variant_color,
                    v.size AS variant_size,
                    v.final_price,
                    v.stock AS variant_stock
                FROM public.cart c
                INNER JOIN public.products p
                    ON p.id = c.product_id
                LEFT JOIN public.product_variants v
                    ON v.id = c.variant_id
                WHERE c.user_id = $1
                ORDER BY c.created_time ASC
                `,
                [user_id]
            );

            if (cartRes.rows.length === 0) {
                throw new Error("Cart is empty");
            }

            cartItems = cartRes.rows.map((row) => ({
                ...row,
                stock: row.variant_id
                    ? row.variant_stock
                    : row.product_stock
            }));
        }

        if (cartItems.length === 0) {
            throw new Error("No items available for order");
        }

        // ============================================================
        // 2. GET ADDRESS
        // ============================================================

        const addressRes = await client.query(
            `
            SELECT
                id,
                country_code,
                address_line_1,
                name,
                user_id,
                mobile,
                address_line_2,
                country,
                state,
                city,
                pincode,
                label,
                instructions,
                phone
            FROM public.address
            WHERE id = $1
                AND user_id = $2
            `,
            [address_id, user_id]
        );

        if (addressRes.rows.length === 0) {
            throw new Error("Address not found");
        }

        const address = addressRes.rows[0];

        // ============================================================
        // 3. GET USER
        // ============================================================

        const userRes = await client.query(
            `
            SELECT
                id,
                name,
                email,
                phone,
                status
            FROM public.users
            WHERE id = $1
                AND status = 'active'
            `,
            [user_id]
        );

        if (userRes.rows.length === 0) {
            throw new Error(
                "User account is inactive or not found"
            );
        }

        const user = userRes.rows[0];

        // ============================================================
        // 4. VALIDATE STOCK FIRST
        // ============================================================

        for (const item of cartItems) {
            const quantity = Number(
                item.total_quantity || 0
            );

            if (quantity <= 0) {
                throw new Error(
                    `Invalid quantity for product: ${item.title}`
                );
            }

            const availableStock = item.stock;

            if (
                availableStock !== null &&
                availableStock !== undefined
            ) {
                if (quantity > Number(availableStock)) {
                    throw new Error(
                        `Insufficient stock for product: ${item.title}`
                    );
                }
            }
        }

        // ============================================================
        // 5. GROUP ITEMS BY SELLER
        // ============================================================

        const sellerGroups = {};

        for (const item of cartItems) {
            const sellerId = item.seller_id;

            if (!sellerId) {
                throw new Error(
                    `Seller not found for product: ${item.title}`
                );
            }

            if (!sellerGroups[sellerId]) {
                sellerGroups[sellerId] = [];
            }

            sellerGroups[sellerId].push(item);
        }


        // ============================================================
        // 6. PAYMENT CONFIG
        // ============================================================

        let payment_status = "pending";
        let payment_gateway = "razorpay";
        let order_status = "placed";

        if (payment_method === "cod") {
            payment_status = "pending";
            payment_gateway = "cod";
            order_status = "placed";
        }

        // ============================================================
        // 7. CALCULATE TOTAL CART SUBTOTAL
        // ============================================================

        let cartSubtotal = 0;

        for (const item of cartItems) {
            const quantity = Number(
                item.total_quantity || 0
            );

            const unitPrice = item.variant_id
                ? Number(item.final_price || 0)
                : Number(item.base_price || 0);

            cartSubtotal += unitPrice * quantity;
        }

        // ============================================================
        // 8. CREATE ORDERS SELLER-WISE
        // ============================================================

        const createdOrders = [];
        let grandTotalAmount = 0;
        let isDeliveryChargesAdded = false;
        for (const sellerId of Object.keys(sellerGroups)) {
            const sellerItems = sellerGroups[sellerId];

            // --------------------------------------------------------
            // Calculate seller-wise totals
            // --------------------------------------------------------



            let sellerSubtotal = 0;
            let sellerQuantity = 0;
            let sellerTaxAmount = 0;

            for (const item of sellerItems) {
                const quantity = Number(
                    item.total_quantity || 0
                );

                const unitPrice = item.variant_id
                    ? Number(item.final_price || 0)
                    : Number(item.base_price || 0);

                const lineTotal = unitPrice * quantity;

                const itemTax =
                    lineTotal *
                    (
                        Number(item.tax_percentage || 0) / 100
                    );

                sellerSubtotal += lineTotal;
                sellerQuantity += quantity;
                sellerTaxAmount += itemTax;
            }

            // --------------------------------------------------------
            // Seller-wise discount
            //
            // Important:
            // Don't apply complete discount_amount
            // to every seller.
            // Distribute total discount proportionally.
            // --------------------------------------------------------

            let sellerDiscount = 0;
            if (
                discount_amount > 0 &&
                cartSubtotal > 0
            ) {
                sellerDiscount =
                    (
                        sellerSubtotal /
                        cartSubtotal
                    ) *
                    Number(discount_amount);
            }

            // Avoid floating point issues
            sellerDiscount = Number(
                sellerDiscount.toFixed(2)
            );

            // --------------------------------------------------------
            // Delivery charge per seller order
            // --------------------------------------------------------

            const delivery_charge = !isDeliveryChargesAdded
                ? data?.delivery_charge
                : 0;

            // --------------------------------------------------------
            // Seller order total
            // --------------------------------------------------------

            const sellerTotalAmount =
                sellerSubtotal +
                delivery_charge +
                sellerTaxAmount -
                sellerDiscount;

            grandTotalAmount += sellerTotalAmount;

            // --------------------------------------------------------
            // Generate order number
            // --------------------------------------------------------

            const order_number =
                generateOrderNumber();

            // --------------------------------------------------------
            // INSERT ORDER
            // --------------------------------------------------------

            const orderRes = await client.query(
                `
                INSERT INTO public.orders (
                    user_id,
                    address_id,
                    order_number,
                    total_items,
                    total_quantity,
                    subtotal,
                    delivery_charge,
                    discount_amount,
                    tax_amount,
                    total_amount,
                    payment_method,
                    payment_status,
                    payment_gateway,
                    discount_percentage,
                    razorpay_order_id,
                    razorpay_payment_id,
                    razorpay_signature,
                    order_status,
                    notes,
                    created_by,
                    modified_by,
                    created_time,
                    modified_time
                )
                VALUES (
                    $1,
                    $2,
                    $3,
                    $4,
                    $5,
                    $6,
                    $7,
                    $8,
                    $9,
                    $10,
                    $11,
                    $12,
                    $13,
                    $14,
                    $15,
                    $16,
                    $17,
                    $18,
                    $19,
                    $20,
                    $21,
                    NOW(),
                    NOW()
                )
                RETURNING *
                `,
                [
                    user_id,
                    address_id,
                    order_number,

                    // Seller's total item count
                    sellerItems.length,

                    // Seller's total quantity
                    sellerQuantity,

                    sellerSubtotal,
                    delivery_charge,
                    sellerDiscount,
                    sellerTaxAmount,
                    sellerTotalAmount,

                    payment_method,
                    payment_status,
                    payment_gateway,

                    discount_percentage,

                    payment_order_id,
                    payment_id,
                    payment_signature,

                    order_status,
                    notes,
                    created_by,
                    modified_by
                ]
            );


            const order = orderRes.rows[0];


            shipmentJobs.push({
                order,
                seller_id: sellerId,
                sellerItems
            });

            // const order = orderRes.rows[0];
            isDeliveryChargesAdded = true;

            // ========================================================
            // 9. INSERT ORDER ITEMS FOR THIS SELLER
            // ========================================================

            for (const item of sellerItems) {
                const quantity = Number(
                    item.total_quantity || 0
                );

                const unitPrice = item.variant_id
                    ? Number(item.final_price || 0)
                    : Number(item.base_price || 0);

                const lineTotal =
                    unitPrice * quantity;

                await client.query(
                    `
                    INSERT INTO public.order_items (
                        order_id,
                        product_id,
                        variant_id,
                        quantity,
                        unit_price,
                        line_total,
                        product_title,
                        product_description,
                        product_brand,
                        product_category,
                        product_tag,
                        product_image_url,
                        variant_color,
                        variant_size,
                        created_by,
                        modified_by,
                        created_time,
                        modified_time
                    )
                    VALUES (
                        $1,
                        $2,
                        $3,
                        $4,
                        $5,
                        $6,
                        $7,
                        $8,
                        $9,
                        $10,
                        $11,
                        $12,
                        $13,
                        $14,
                        $15,
                        $16,
                        NOW(),
                        NOW()
                    )
                    `,
                    [
                        order.id,
                        item.product_id,
                        item.variant_id,
                        quantity,
                        unitPrice,
                        lineTotal,

                        item.title,
                        item.description,
                        item.brand,
                        item.category,
                        item.tag,
                        item.image_url,

                        item.variant_color,
                        item.variant_size,

                        created_by,
                        modified_by
                    ]
                );
            }

            // ========================================================
            // 10. INSERT ADDRESS SNAPSHOT
            // ========================================================

            await client.query(
                `
                INSERT INTO public.order_address_snapshot (
                    order_id,
                    address_id,
                    name,
                    mobile,
                    phone,
                    country_code,
                    address_line_1,
                    address_line_2,
                    country,
                    state,
                    city,
                    pincode,
                    label,
                    instructions,
                    created_time
                )
                VALUES (
                    $1,
                    $2,
                    $3,
                    $4,
                    $5,
                    $6,
                    $7,
                    $8,
                    $9,
                    $10,
                    $11,
                    $12,
                    $13,
                    $14,
                    NOW()
                )
                `,
                [
                    order.id,
                    address.id,
                    address.name,
                    address.mobile,
                    address.phone,
                    address.country_code,
                    address.address_line_1,
                    address.address_line_2,
                    address.country,
                    address.state,
                    address.city,
                    address.pincode,
                    address.label,
                    address.instructions
                ]
            );

            // ========================================================
            // 11. INSERT USER SNAPSHOT
            // ========================================================

            await client.query(
                `
                INSERT INTO public.order_user_snapshot (
                    order_id,
                    user_id,
                    full_name,
                    email,
                    mobile,
                    created_time
                )
                VALUES (
                    $1,
                    $2,
                    $3,
                    $4,
                    $5,
                    NOW()
                )
                `,
                [
                    order.id,
                    user.id,
                    user.name || "",
                    user.email || "",
                    user.phone || ""
                ]
            );

            // Keep every created order
            createdOrders.push(order);
        }

        // ============================================================
        // 12. DELETE CART
        // ============================================================

        if (!items || items.length === 0) {
            await client.query(
                `
                DELETE FROM public.cart
                WHERE user_id = $1
                `,
                [user_id]
            );
        }

        // ============================================================
        // 13. COMMIT
        // ============================================================

        await client.query("COMMIT");

        // ============================================================
        // 14. TRIGGER NOTIFICATIONS / PAYMENTS
        // ============================================================

        for (const order of createdOrders) {
            notificationTriggers
                .onOrderCreated(
                    order.id,
                    user_id
                )
                .catch(console.error);

            sellerPaymentModal
                .recordOrderPayments(
                    order.id
                )
                .catch(console.error);
        }



        const order_ids = createdOrders?.map(order => ({
            id: order.id
        })) || [];



        try {
            const response = await createDelhiveryOrder(data, order_ids);
            return {
                success: response.success,
                message: response.message,
                data: response.data || null,
                error: response.error || null
            };

        } catch (shipmentError) {
            console.error(
                `Delhivery shipment failed :`,
                shipmentError
            );

            return {
                success: false,
                message: "Shipment creation failed",
                error: shipmentError.message
            };
        }


    } catch (error) {
        await client.query("ROLLBACK");
        throw error;

    } finally {
        client.release();
    }
};


exports.getCustomerOrders = async (user_id) => {
    const res = await pool.query(
        `
        SELECT o.*
        FROM public.orders o
        INNER JOIN public.users u ON u.id = o.user_id
        WHERE o.user_id = $1 AND u.status = 'active'
        ORDER BY o.created_time DESC
        `,
        [user_id]
    );

    const orders = res.rows;
    for (const order of orders) {
        const itemsRes = await pool.query(
            `
            SELECT oi.*, p.*
            FROM public.order_items oi
            LEFT JOIN public.products p ON p.id = oi.product_id
            WHERE oi.order_id = $1 
            ORDER BY oi.created_time ASC
            `,
            [order.id]
        );
        order.items = itemsRes.rows;

        const addressRes = await pool.query(
            `SELECT * FROM public.order_address_snapshot WHERE order_id = $1`,
            [order.id]
        );
        order.address_snapshot = addressRes.rows[0] || null;

        const userRes = await pool.query(
            `SELECT * FROM public.order_user_snapshot WHERE order_id = $1`,
            [order.id]
        );
        order.user_snapshot = userRes.rows[0] || null;
    }

    return orders;
};


exports.getCustomerOrderById = async (user_id, order_id) => {
    const orderRes = await pool.query(
        `
        SELECT *
        FROM public.orders
        WHERE id = $1 AND user_id = $2
        `,
        [order_id, user_id]
    );

    if (orderRes.rows.length === 0) {
        return null;
    }

    const order = orderRes.rows[0];


    const itemsRes = await pool.query(
        `
        SELECT oi.*, p.is_return, p.is_replace, p.return_replace_duration, oi.waybill, p.seller_id
        FROM public.order_items oi
        LEFT JOIN public.products p ON p.id = oi.product_id
        WHERE oi.order_id = $1
        ORDER BY oi.created_time ASC
        `,
        [order_id]
    );

    const addressRes = await pool.query(
        `
        SELECT *
        FROM public.order_address_snapshot
        WHERE order_id = $1
        `,
        [order_id]
    );

    const userRes = await pool.query(
        `
        SELECT *
        FROM public.order_user_snapshot
        WHERE order_id = $1
        `,
        [order_id]
    );

    return {
        ...order,
        items: itemsRes.rows,
        address_snapshot: addressRes.rows[0] || null,
        user_snapshot: userRes.rows[0] || null
    };
};

exports.getCustomerOrderByIdForBulkOrderCancel = async (order_id) => {
    const orderRes = await pool.query(
        `
        SELECT *
        FROM public.orders
        WHERE id = $1
        `,
        [order_id]
    );

    if (orderRes.rows.length === 0) {
        return null;
    }

    const order = orderRes.rows[0];


    const itemsRes = await pool.query(
        `
        SELECT oi.*, p.is_return, p.is_replace, p.return_replace_duration, oi.waybill, p.seller_id
        FROM public.order_items oi
        LEFT JOIN public.products p ON p.id = oi.product_id
        WHERE oi.order_id = $1
        ORDER BY oi.created_time ASC
        `,
        [order_id]
    );

    const addressRes = await pool.query(
        `
        SELECT *
        FROM public.order_address_snapshot
        WHERE order_id = $1
        `,
        [order_id]
    );

    const userRes = await pool.query(
        `
        SELECT *
        FROM public.order_user_snapshot
        WHERE order_id = $1
        `,
        [order_id]
    );

    return {
        ...order,
        items: itemsRes.rows,
        address_snapshot: addressRes.rows[0] || null,
        user_snapshot: userRes.rows[0] || null
    };
};


exports.getSellerOrders = async (seller_id) => {
    const res = await pool.query(
        `
        SELECT DISTINCT 
            o.*
        FROM public.orders o
        INNER JOIN public.order_items oi ON oi.order_id = o.id
        INNER JOIN public.products p ON p.id = oi.product_id
        INNER JOIN public.users u ON u.id = p.seller_id
        WHERE p.seller_id = $1 
          AND u.status = 'active'
        ORDER BY o.created_time DESC
        `,
        [seller_id]
    );

    const orders = res.rows;

    for (const order of orders) {
        const itemsRes = await pool.query(
            `
            SELECT 
                oi.*,
                p.seller_id,
                u.name AS seller_name,
                u.email AS seller_email,
                u.phone AS seller_phone,
                u.business_name AS seller_business_name
            FROM public.order_items oi
            INNER JOIN public.products p ON p.id = oi.product_id
            INNER JOIN public.users u ON u.id = p.seller_id
            WHERE oi.order_id = $1 
              AND p.seller_id = $2
              AND u.status = 'active'
            ORDER BY oi.created_time ASC
            `,
            [order.id, seller_id]
        );

        order.items = itemsRes.rows;

        const sellerInfo = await pool.query(
            `
            SELECT 
                id,
                name,
                email,
                password,
                role,
                created_at,
                first_name,
                last_name,
                phone,
                gender,
                notify,
                business_name,
                dob,
                bio,
                website,
                avatar,
                business_type,
                gstin,
                store_description,
                address_line_1,
                city,
                state,
                pincode,
                country,
                notification_preferences,
                status,
                seller_signature,
                pickup_serviceable,
                delhivery_pickup_address_id,
                delhivery_pickup_code
            FROM public.users u
            WHERE id = $1
            `,
            [seller_id]
        );

        order.seller_info = sellerInfo.rows[0] || null;

        const addressRes = await pool.query(
            `SELECT * FROM public.order_address_snapshot WHERE order_id = $1`,
            [order.id]
        );
        order.address_snapshot = addressRes.rows[0] || null;

        const userRes = await pool.query(
            `SELECT * FROM public.order_user_snapshot WHERE order_id = $1`,
            [order.id]
        );
        order.user_snapshot = userRes.rows[0] || null;
    }

    return orders;
};

// =====================================
// GET SINGLE SELLER ORDER
// =====================================
exports.getSellerOrderById = async (seller_id, order_id) => {
    const orderCheckRes = await pool.query(
        `
        SELECT DISTINCT 
            o.*
        FROM public.orders o
        INNER JOIN public.order_items oi
            ON oi.order_id = o.id
        INNER JOIN public.products p
            ON p.id = oi.product_id
        WHERE o.id = $1
          AND p.seller_id = $2
        `,
        [order_id, seller_id]
    );

    if (orderCheckRes.rows.length === 0) {
        return null;
    }

    const order = orderCheckRes.rows[0];

    const itemsRes = await pool.query(
        `
        SELECT oi.*
        FROM public.order_items oi
        INNER JOIN public.products p
            ON p.id = oi.product_id
        WHERE oi.order_id = $1
          AND p.seller_id = $2
        ORDER BY oi.created_time ASC
        `,
        [order_id, seller_id]
    );

    const addressRes = await pool.query(
        `
        SELECT *
        FROM public.order_address_snapshot
        WHERE order_id = $1
        `,
        [order_id]
    );

    const userRes = await pool.query(
        `
        SELECT *
        FROM public.order_user_snapshot
        WHERE order_id = $1
        `,
        [order_id]
    );

    return {
        ...order,
        items: itemsRes.rows,
        address_snapshot: addressRes.rows[0] || null,
        user_snapshot: userRes.rows[0] || null
    };
};

exports.getOrderById = async (order_id) => {

    const orderRes = await pool.query(
        `
        SELECT *
        FROM public.orders
        WHERE id = $1`,
        [order_id]
    );

    if (orderRes.rows.length === 0) {
        return null;
    }

    const order = orderRes.rows[0];

    const itemsRes = await pool.query(
        `
    SELECT 
        oi.*,
        p.weight, p.length, p.width, p.height,
        p.is_return, p.is_replace, p.return_replace_duration, p.seller_id,
        json_build_object(
            'single', json_build_object(
                'length', COALESCE(p.length, 0),
                'width', COALESCE(p.width, 0),
                'height', COALESCE(p.height, 0),
                'weight', COALESCE(p.weight, 0)
            ),
            'quantity', oi.quantity,
            'final_pack', json_build_object(
                'length', COALESCE(p.length, 0),
                'width', COALESCE(p.width, 0),
                'height', COALESCE(p.height, 0),
                'weight', COALESCE(p.weight, 0) * oi.quantity
            )
        ) as dimension_snapshot
    FROM public.order_items oi
    LEFT JOIN public.products p ON p.id = oi.product_id
    WHERE oi.order_id = $1
    ORDER BY oi.created_time ASC`,
        [order_id]
    );

    const addressRes = await pool.query(
        `
        SELECT *
        FROM public.order_address_snapshot
        WHERE order_id = $1
        `,
        [order_id]
    );

    const userRes = await pool.query(
        `
        SELECT *
        FROM public.order_user_snapshot
        WHERE order_id = $1
        `,
        [order_id]
    );

    const sellerDetails = await pool.query(
        `
        SELECT id, name, email, phone, business_name, store_description, avatar, status, seller_signature
        FROM public.users
        WHERE id = (
            SELECT created_by FROM public.products WHERE id = (
                SELECT product_id FROM public.order_items WHERE order_id = $1 LIMIT 1
            )
        )
        `,
        [order_id]
    );

    const sellerAddress = sellerDetails.rows[0]?.id ? await pool.query(
        `SELECT * from public.address where user_id = $1`,
        [sellerDetails.rows[0].id]
    ) : { rows: [] };

    return {
        ...order,
        items: itemsRes.rows,
        address_snapshot: addressRes.rows[0] || null,
        user_snapshot: userRes.rows[0] || null,
        seller_info: { info: sellerDetails.rows[0] || null, address: sellerAddress?.rows[0] || null }
    };
};

// =====================================
// GET ORDER ITEMS
// =====================================
exports.getOrderItems = async (order_id) => {
    const res = await pool.query(
        `
        SELECT 
            oi.*,
            p.weight,
            p.length,
            p.width,
            p.height,
            p.seller_id,
            p.is_return,
            p.is_replace,
            p.return_replace_duration,
            EXISTS(SELECT 1 FROM public.reviews r WHERE r.order_id = oi.order_id AND r.product_id = oi.product_id) as is_reviewed,
            json_build_object(
                'single', json_build_object(
                    'length', COALESCE(p.length, 0),
                    'width', COALESCE(p.width, 0),
                    'height', COALESCE(p.height, 0),
                    'weight', COALESCE(p.weight, 0)
                ),
                'quantity', oi.quantity,
                'final_pack', json_build_object(
                    'length', COALESCE(p.length, 0),
                    'width', COALESCE(p.width, 0),
                    'height', COALESCE(p.height, 0) * COALESCE(oi.quantity, 1),
                    'weight', COALESCE(p.weight, 0) * COALESCE(oi.quantity, 1)
                )
            ) AS dimension
        FROM public.order_items oi
        LEFT JOIN public.products p ON p.id = oi.product_id
        WHERE oi.order_id = $1
        ORDER BY oi.created_time ASC
        `,
        [order_id]
    );

    return res.rows;
};

// =====================================
// GET ORDER ADDRESS SNAPSHOT
// =====================================
exports.getOrderAddressSnapshot = async (order_id) => {
    const res = await pool.query(
        `
        SELECT *
        FROM public.order_address_snapshot
        WHERE order_id = $1
        `,
        [order_id]
    );

    return res.rows[0] || null;
};

// =====================================
// GET ORDER USER SNAPSHOT
// =====================================
exports.getOrderUserSnapshot = async (order_id) => {
    const res = await pool.query(
        `
        SELECT *
        FROM public.order_user_snapshot
        WHERE order_id = $1
        `,
        [order_id]
    );

    return res.rows[0] || null;
};

// =====================================
// UPDATE ORDER STATUS
// =====================================


exports.updateOrderStatus = async (
    order_ids,
    order_status,
    modified_by = null,
    user_id,
    pickup_request_payload = {}
) => {
    const client = await pool.connect();

    let transactionStarted = false;
    let updatedOrders = [];
    let lowStockItems = [];
    let shipmentWaybillsToCancel = [];


    try {
        // -----------------------------------------------
        // 1. BASIC VALIDATION
        // -----------------------------------------------
        if (!Array.isArray(order_ids) || order_ids.length === 0) {
            throw new Error("Please select at least one order");
        }

        const uniqueOrderIds = [...new Set(order_ids)];

        if (uniqueOrderIds.length !== order_ids.length) {
            throw new Error("Duplicate order IDs are not allowed");
        }

        if (!user_id) {
            throw new Error("Seller user ID is required");
        }

        if (order_status === "processing") {
            const {
                pickup_date,
                pickup_time,
                expected_package_count
            } = pickup_request_payload;

            if (!pickup_date || !pickup_time || !expected_package_count) {
                throw new Error("Pickup date, time and package count are required");
            }

            if (!/^\d{4}-\d{2}-\d{2}$/.test(pickup_date)) {
                throw new Error("Invalid pickup date format. Use YYYY-MM-DD");
            }

            if (!/^\d{2}:\d{2}:\d{2}$/.test(pickup_time)) {
                throw new Error("Invalid pickup time format. Use HH:mm:ss");
            }

            if (
                !Number.isInteger(Number(expected_package_count)) ||
                Number(expected_package_count) <= 0
            ) {
                throw new Error("Expected package count must be a positive integer");
            }
        }

        await client.query("BEGIN");
        transactionStarted = true;

        // -----------------------------------------------
        // 2. FETCH SELLER AND PICKUP LOCATION
        // -----------------------------------------------
        const userResult = await client.query(
            `SELECT id, delhivery_pickup_address_id
             FROM public.users
             WHERE id = $1
             FOR UPDATE`,
            [user_id]
        );

        if (userResult.rowCount === 0) {
            throw new Error("Seller user not found");
        }

        const seller = userResult.rows[0];

        // -----------------------------------------------
        // 3. LOCK AND FETCH ALL SELECTED ORDERS
        // -----------------------------------------------
        const ordersResult = await client.query(
            `SELECT *
             FROM public.orders
             WHERE id = ANY($1::uuid[])
             ORDER BY id
             FOR UPDATE`,
            [uniqueOrderIds]
        );

        if (ordersResult.rowCount !== uniqueOrderIds.length) {
            throw new Error("One or more selected orders were not found");
        }

        const orders = ordersResult.rows;


        // -----------------------------------------------
        // 4. VALIDATE CURRENT ORDER STATUSES
        // -----------------------------------------------
        if (order_status === "processing") {
            const invalidOrders = orders.filter(
                (order) => order.order_status !== "confirmed"
            );


            if (invalidOrders.length > 0) {
                throw new Error(
                    "Only confirmed orders can be moved to processing"
                );
            }

            if (!seller.delhivery_pickup_address_id) {
                throw new Error("Delhivery pickup warehouse is not registered");
            }
        }

        // -----------------------------------------------
        // 5. FETCH ORDER ITEMS
        // -----------------------------------------------
        const itemsResult = await client.query(
            `SELECT *
             FROM public.order_items
             WHERE order_id = ANY($1::uuid[])
             ORDER BY order_id, id
             FOR UPDATE`,
            [uniqueOrderIds]
        );

        const itemsByOrder = new Map();

        for (const item of itemsResult.rows) {
            if (!itemsByOrder.has(String(item.order_id))) {
                itemsByOrder.set(String(item.order_id), []);
            }

            itemsByOrder.get(String(item.order_id)).push(item);
        }

        // -----------------------------------------------
        // 6. UPDATE EACH ORDER
        // -----------------------------------------------
        const stockDeductedStatuses = [
            "confirmed",
            "processing",
            "shipped",
            "delivered"
        ];

        for (const order of orders) {
            const previousStatus = order.order_status;
            const orderItems = itemsByOrder.get(String(order.id)) || [];

            // -------------------------------------------
            // DEDUCT STOCK ON CONFIRMATION
            // -------------------------------------------
            if (
                order_status === "confirmed" &&
                previousStatus !== "confirmed"
            ) {
                for (const item of orderItems) {
                    const quantity = Number(item.quantity || 0);

                    if (!Number.isFinite(quantity) || quantity <= 0) {
                        throw new Error(
                            `Invalid quantity for ${item.product_title}`
                        );
                    }

                    if (item.variant_id) {
                        const variantResult = await client.query(
                            `UPDATE public.product_variants
                             SET stock = stock - $1,
                                 modified_time = NOW()
                             WHERE id = $2
                               AND stock >= $1
                             RETURNING id`,
                            [quantity, item.variant_id]
                        );

                        if (variantResult.rowCount === 0) {
                            throw new Error(
                                `Insufficient stock for variant: ${item.product_title}`
                            );
                        }

                        await client.query(
                            `UPDATE public.products
                             SET stock = (
                                 SELECT COALESCE(SUM(stock), 0)
                                 FROM public.product_variants
                                 WHERE product_id = $1
                             ),
                             modified_time = NOW()
                             WHERE id = $1`,
                            [item.product_id]
                        );
                    } else {
                        const productResult = await client.query(
                            `UPDATE public.products
                             SET stock = stock - $1,
                                 modified_time = NOW()
                             WHERE id = $2
                               AND stock >= $1
                             RETURNING id`,
                            [quantity, item.product_id]
                        );

                        if (productResult.rowCount === 0) {
                            throw new Error(
                                `Insufficient stock for product: ${item.product_title}`
                            );
                        }
                    }

                    await client.query(
                        `UPDATE public.products
                         SET sold = COALESCE(sold, 0) + $1,
                             modified_time = NOW()
                         WHERE id = $2`,
                        [quantity, item.product_id]
                    );

                    lowStockItems.push({
                        product_id: item.product_id,
                        variant_id: item.variant_id
                    });
                }
            }

            // -------------------------------------------
            // RESTORE STOCK ON CANCELLATION
            // -------------------------------------------
            if (
                order_status === "cancelled" &&
                stockDeductedStatuses.includes(previousStatus)
            ) {
                for (const item of orderItems) {
                    const quantity = Number(item.quantity || 0);

                    if (quantity <= 0) continue;

                    if (item.variant_id) {
                        await client.query(
                            `UPDATE public.product_variants
                             SET stock = stock + $1,
                                 modified_time = NOW()
                             WHERE id = $2`,
                            [quantity, item.variant_id]
                        );

                        await client.query(
                            `UPDATE public.products
                             SET stock = (
                                 SELECT COALESCE(SUM(stock), 0)
                                 FROM public.product_variants
                                 WHERE product_id = $1
                             ),
                             modified_time = NOW()
                             WHERE id = $1`,
                            [item.product_id]
                        );
                    } else {
                        await client.query(
                            `UPDATE public.products
                             SET stock = stock + $1,
                                 modified_time = NOW()
                             WHERE id = $2`,
                            [quantity, item.product_id]
                        );
                    }

                    await client.query(
                        `UPDATE public.products
                         SET sold = GREATEST(0, COALESCE(sold, 0) - $1),
                             modified_time = NOW()
                         WHERE id = $2`,
                        [quantity, item.product_id]
                    );

                    if (item.waybill) {
                        shipmentWaybillsToCancel.push(item.waybill);
                    }
                }
            }

            // -------------------------------------------
            // UPDATE ORDER STATUS
            // -------------------------------------------
       
            if (order.order_status === "processing" && order_status === "confirmed") {
                throw new Error(
                    "You can't change the status of a processing order."
                );
            }


            const updateResult = await client.query(
                `UPDATE public.orders
                 SET order_status = $1,
                     modified_by = $2,
                     modified_time = NOW()
                 WHERE id = $3
                 RETURNING *`,
                [order_status, modified_by, order.id]
            );

            updatedOrders.push(updateResult.rows[0]);
        }

        // -----------------------------------------------
        // 7. COMMIT DATABASE
        // -----------------------------------------------
        await client.query("COMMIT");
        transactionStarted = false;

    } catch (error) {
        if (transactionStarted) {
            await client.query("ROLLBACK");
        }

        throw error;
    } finally {
        client.release();
    }
    // -----------------------------------------------
    // 8. DELHIVERY PICKUP REQUEST
    // -----------------------------------------------
    if (order_status == "processing") {

        const user_res = await client.query(
            `SELECT delhivery_pickup_address_id
            FROM public.users
            WHERE id = $1`,
            [user_id]
        );

        if (user_res.rowCount === 0) {
            throw new Error("User Not Found");
        }

        const pickupLocation = user_res.rows[0].delhivery_pickup_address_id;

        if (!pickupLocation) {
            throw new Error("Delhivery pickup location not registered");
        }
        const { pickup_date } = pickup_request_payload;
        const { pickup_time } = pickup_request_payload;
        const { expected_package_count } = pickup_request_payload;

        const res = await client.query(
            `SELECT * FROM public.pickup_requests WHERE scheduled_date = $1 AND  seller_id = $2`,
            [pickup_date, modified_by]
        );


        if (res?.rowCount == 0) {
            try {

                const res = await axios.post(
                    `${process.env.DELHIVERY_BASE_URL}/fm/request/new/`,
                    {
                        ...pickup_request_payload,
                        pickup_location: pickupLocation
                    },
                    {
                        headers: {
                            Authorization: `Token ${process.env.DELHIVERY_TOKEN}`,
                            "Content-Type": "application/json",
                            Accept: "application/json"
                        },
                        timeout: 30000
                    }
                );
                
                if (!res.data.pr_exist) {
                    await client.query(
                        `INSERT INTO public.pickup_requests(scheduled_date, seller_id, parcel_qty, pickup_time) VALUES($1, $2, $3, $4)`,
                        [pickup_date, modified_by, expected_package_count, pickup_time]
                    );
                }

            } catch (error) {
                console.error(
                    "Pickup request creation error:",
                    error.response?.data || error.message
                );

                throw new Error(
                    error.response?.data?.message ||
                    "Failed to create Delhivery pickup request"
                );
            }
        }

    }

    // -----------------------------------------------
    // 10. TRIGGER NOTIFICATIONS AND PAYMENT UPDATES
    // -----------------------------------------------
    for (const order of updatedOrders) {
        notificationTriggers
            .onOrderStatusUpdated(order.id, order_status)
            .catch(console.error);

        sellerPaymentModal
            .updatePaymentStatusByOrder(order.id, order_status)
            .catch(console.error);
    }

    // -----------------------------------------------
    // 11. LOW STOCK CHECKS
    // -----------------------------------------------
    if (order_status === "confirmed") {
        const uniqueItems = [
            ...new Map(
                lowStockItems.map((item) => [
                    `${item.product_id}_${item.variant_id || ""}`,
                    item
                ])
            ).values()
        ];

        for (const item of uniqueItems) {
            notificationTriggers
                .checkLowStock(item.product_id, item.variant_id)
                .catch(console.error);
        }
    }

    return updatedOrders;
};



// =====================================
// UPDATE PAYMENT STATUS
// =====================================
exports.updatePaymentStatus = async (order_id, payment_status, modified_by = null) => {
    const res = await pool.query(
        `
        UPDATE public.orders
        SET payment_status = $1,
            modified_by = $2,
            modified_time = NOW()
        WHERE id = $3
        RETURNING *
        `,
        [payment_status, modified_by, order_id]
    );

    if (res.rows.length > 0) {
        sellerPaymentModal.updatePaymentStatusByOrder(order_id, null, payment_status).catch(console.error);
    }

    if (res.rows.length === 0) {
        throw new Error("Order not found");
    }

    return res.rows[0];
};

// =====================================
// VERIFY RAZORPAY PAYMENT
// =====================================
exports.verifyOrderPayment = async ({
    order_id,
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature,
    modified_by = null
}) => {
    const expectedSignature = crypto
        .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
        .update(`${razorpay_order_id}|${razorpay_payment_id}`)
        .digest("hex");

    if (expectedSignature !== razorpay_signature) {
        throw new Error("Invalid Razorpay signature");
    }

    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        const orderRes = await client.query(
            `
            SELECT *
            FROM public.orders
            WHERE id = $1
            `,
            [order_id]
        );

        if (orderRes.rows.length === 0) {
            throw new Error("Order not found");
        }

        const order = orderRes.rows[0];

        if (order.payment_status === 'paid') {
            await client.query("COMMIT");
            return {
                success: true,
                message: "Payment already verified",
                data: {
                    order_id: order.id,
                    payment_status: order.payment_status,
                    order_status: order.order_status,
                    razorpay_payment_id: order.razorpay_payment_id
                }
            };
        }

        await client.query(
            `
            UPDATE public.orders
            SET razorpay_order_id = $1,
                razorpay_payment_id = $2,
                razorpay_signature = $3,
                payment_status = 'paid',
                payment_gateway = 'razorpay',
                order_status = 'confirmed',
                modified_by = $4,
                modified_time = NOW()
            WHERE id = $5
            `,
            [
                razorpay_order_id,
                razorpay_payment_id,
                razorpay_signature,
                modified_by,
                order_id
            ]
        );

        // OPTIONAL: reduce stock after successful online payment
        const itemsRes = await client.query(
            `
            SELECT *
            FROM public.order_items
            WHERE order_id = $1
            `,
            [order_id]
        );

        for (const item of itemsRes.rows) {
            const quantity = Number(item.quantity || 0);
            if (item.variant_id) {
                const vRes = await client.query(
                    `UPDATE public.product_variants
                     SET stock = stock - $1, modified_time = NOW()
                     WHERE id = $2 AND stock >= $1
                     RETURNING id`,
                    [quantity, item.variant_id]
                );
                if (vRes.rows.length === 0) throw new Error(`Insufficient stock for variant: ${item.product_title}`);

                await client.query(
                    `UPDATE public.products
                     SET stock = (SELECT COALESCE(SUM(stock), 0) FROM public.product_variants WHERE product_id = $1),
                         modified_time = NOW()
                     WHERE id = $1`,
                    [item.product_id]
                );
            } else {
                const pRes = await client.query(
                    `UPDATE public.products
                     SET stock = stock - $1, modified_time = NOW()
                     WHERE id = $2 AND stock >= $1
                     RETURNING id`,
                    [quantity, item.product_id]
                );
                if (pRes.rows.length === 0) throw new Error(`Insufficient stock for product: ${item.product_title}`);
            }
            await client.query(
                `UPDATE public.products SET sold = COALESCE(sold, 0) + $1, modified_time = NOW() WHERE id = $2`,
                [quantity, item.product_id]
            );
        }

        await client.query("COMMIT");

        // SYNC PAYMENTS
        sellerPaymentModal.updatePaymentStatusByOrder(order_id, 'confirmed', 'paid').catch(console.error);

        // TRIGGER NOTIFICATIONS
        notificationTriggers.onPaymentSuccessful(order.id).catch(console.error);
        for (const item of itemsRes.rows) {
            notificationTriggers.checkLowStock(item.product_id, item.variant_id).catch(console.error);
        }

        return {
            success: true,
            message: "Payment verified and order confirmed",
            data: {
                order_id: order.id,
                payment_status: "paid",
                order_status: "confirmed",
                razorpay_payment_id
            }
        };
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }
};

// =====================================
// CANCEL ORDER
// =====================================
exports.cancelOrder = async (order_id, modified_by = null, order = {}) => {
    const res = await pool.query(
        `
        UPDATE public.orders
        SET order_status = 'cancelled',
            modified_by = $1,
            modified_time = NOW()
        WHERE id = $2
        RETURNING *
        `,
        [modified_by, order_id]
    );

    if (res.rows.length === 0) {
        throw new Error("Order not found");
    }


    try {
        await Promise.all(
            order.items.map(async (item) => {
                return await cancelShipment({
                    waybill: item.waybill
                });
            })
        );
    } catch (error) {
        console.error(
            "Shipment Cancellation Error:",
            error.response?.data || error.message
        );
    }


    // TRIGGER NOTIFICATION
    notificationTriggers.onOrderStatusUpdated(order_id, 'cancelled').catch(console.error);
    sellerPaymentModal.updatePaymentStatusByOrder(order_id, 'cancelled').catch(console.error);

    return res.rows[0];
};