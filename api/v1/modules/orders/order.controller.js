const orderService = require("./order.modal");
const Response = require('../response');
const ResponseManager = require("../response");

// =====================================
// CREATE ORDER
// =====================================
exports.createOrder = async (req, res) => {
    try {
        const {
            address_id,
            payment_method,
            payment_gateway,
            payment_order_id,
            payment_id,
            payment_signature,
            discount_amount,
            discount_percentage,
            notes,
            cart_items // Added for Buy Now
        } = req.body;


        const user_id = req.user?.id || null;


        const created_by = req.user?.id || req.body.created_by || null;
        const modified_by = req.user?.id || req.body.modified_by || null;

        if (!user_id) {
            return res.status(400).json({
                success: false,
                message: "user_id is required"
            });
        }

        if (!address_id) {
            return res.status(400).json({
                success: false,
                message: "address_id is required"
            });
        }

        if (!payment_method) {
            return res.status(400).json({
                success: false,
                message: "payment_method is required"
            });
        }

        const allowedPaymentMethods = ["cod", "upi", "card", "netbanking", "wallet"];
        if (!allowedPaymentMethods.includes(payment_method)) {
            return res.status(400).json({
                success: false,
                message: "Invalid payment method"
            });
        }

        const data = await orderService.createOrderFromCart({
            user_id,
            address_id,
            payment_method,
            payment_gateway,
            payment_order_id,
            payment_id,
            payment_signature,
            discount_amount,
            discount_percentage,
            notes,
            created_by,
            modified_by,
            items: cart_items // Pass items if provided (for Buy Now)
        }, req.body);


        if (data.success)
            return res.status(201).json({
                success: true,
                message: "Order created successfully",
                data
            });
        else
            return res.status(500).json({
                success: false,
                message: "Delhivery Order Not Created"
            });
    } catch (err) {
        console.error("CREATE ORDER ERROR:", err);
        return res.status(500).json({
            success: false,
            message: err.message || "Internal Server Error"
        });
    }
};

// =====================================
// GET CUSTOMER ORDERS
// =====================================
exports.getCustomerOrders = async (req, res) => {
    try {
        const user_id = req.user.id; // Enforce logged-in user ID

        const data = await orderService.getCustomerOrders(user_id);

        return res.status(200).json({
            success: true,
            message: "Customer orders fetched successfully",
            data
        });
    } catch (err) {
        console.error("GET CUSTOMER ORDERS ERROR:", err);
        return res.status(500).json({
            success: false,
            message: err.message || "Internal Server Error"
        });
    }
};

// =====================================
// GET SINGLE CUSTOMER ORDER
// =====================================
exports.getCustomerOrderById = async (req, res) => {
    try {
        const user_id = req.user.id; // Enforce logged-in user ID
        const { order_id } = req.params;

        const data = await orderService.getCustomerOrderById(user_id, order_id);

        if (!data) {
            return res.status(404).json({
                success: false,
                message: "Order not found or unauthorized"
            });
        }

        return res.status(200).json({
            success: true,
            message: "Customer order fetched successfully",
            data
        });
    } catch (err) {
        console.error("GET CUSTOMER ORDER BY ID ERROR:", err);
        return res.status(500).json({
            success: false,
            message: err.message || "Internal Server Error"
        });
    }
};


exports.getSellerOrders = async (req, res) => {
    try {
        const { seller_id } = req.params;
        if(req?.user?.role != 'seller'){
            return ResponseManager.unauthorized(res);
        }
        const data = await orderService.getSellerOrders(seller_id);
        return ResponseManager.success(res, "Record Successfully Fetched", data);
    } catch (err) {
        console.error("GET SELLER ORDERS ERROR:", err);
        return res.status(500).json({
            success: false,
            message: err.message || "Internal Server Error"
        });
    }
};


exports.getSellerOrderById = async (req, res) => {
    try {
        const { seller_id, order_id } = req.params;

        const data = await orderService.getSellerOrderById(seller_id, order_id);

        if (!data) {
            return res.status(404).json({
                success: false,
                message: "Order not found"
            });
        }

        return res.status(200).json({
            success: true,
            message: "Seller order fetched successfully",
            data
        });
    } catch (err) {
        console.error("GET SELLER ORDER BY ID ERROR:", err);
        return res.status(500).json({
            success: false,
            message: err.message || "Internal Server Error"
        });
    }
};

// =====================================
// GET FULL ORDER DETAILS
// =====================================
exports.getOrderById = async (req, res) => {
    try {
        const { order_id } = req.params;

        // For security, customers can only see their own orders
        const data = await orderService.getOrderById(order_id);
        if (!data) {
            return res.status(404).json({
                success: false,
                message: "Order not found or unauthorized"
            });
        }

        return res.status(200).json({
            success: true,
            message: "Order fetched successfully",
            data
        });
    } catch (err) {
        console.error("GET ORDER BY ID ERROR:", err);
        return res.status(500).json({
            success: false,
            message: err.message || "Internal Server Error"
        });
    }
};

// =====================================
// GET ORDER ITEMS
// =====================================
exports.getOrderItems = async (req, res) => {
    try {
        const { order_id } = req.params;
        const user_id = req.user.id;

        // Verify ownership before returning items
        const order = await orderService.getCustomerOrderById(user_id, order_id);
        if (!order) {
            return res.status(403).json({ success: false, message: "Unauthorized access to order items" });
        }

        const data = await orderService.getOrderItems(order_id);

        return res.status(200).json({
            success: true,
            message: "Order items fetched successfully",
            data
        });
    } catch (err) {
        console.error("GET ORDER ITEMS ERROR:", err);
        return res.status(500).json({
            success: false,
            message: err.message || "Internal Server Error"
        });
    }
};

// =====================================
// GET ORDER ADDRESS SNAPSHOT
// =====================================
exports.getOrderAddressSnapshot = async (req, res) => {
    try {
        const { order_id } = req.params;
        const user_id = req.user.id;

        // Verify ownership
        const order = await orderService.getCustomerOrderById(user_id, order_id);
        if (!order) {
            return res.status(403).json({ success: false, message: "Unauthorized access to address snapshot" });
        }

        const data = await orderService.getOrderAddressSnapshot(order_id);

        if (!data) {
            return res.status(404).json({
                success: false,
                message: "Address snapshot not found"
            });
        }

        return res.status(200).json({
            success: true,
            message: "Order address snapshot fetched successfully",
            data
        });
    } catch (err) {
        console.error("GET ORDER ADDRESS SNAPSHOT ERROR:", err);
        return res.status(500).json({
            success: false,
            message: err.message || "Internal Server Error"
        });
    }
};

// =====================================
// GET ORDER USER SNAPSHOT
// =====================================
exports.getOrderUserSnapshot = async (req, res) => {
    try {
        const { order_id } = req.params;
        const user_id = req.user.id;

        // Verify ownership
        const order = await orderService.getCustomerOrderById(user_id, order_id);
        if (!order) {
            return res.status(403).json({ success: false, message: "Unauthorized access to user snapshot" });
        }

        const data = await orderService.getOrderUserSnapshot(order_id);

        if (!data) {
            return res.status(404).json({
                success: false,
                message: "User snapshot not found"
            });
        }

        return res.status(200).json({
            success: true,
            message: "Order user snapshot fetched successfully",
            data
        });
    } catch (err) {
        console.error("GET ORDER USER SNAPSHOT ERROR:", err);
        return res.status(500).json({
            success: false,
            message: err.message || "Internal Server Error"
        });
    }
};

// =====================================
// UPDATE ORDER STATUS
// =====================================
exports.updateOrderStatus = async (req, res) => {
    try {

        const modified_by = req.user?.id || null;
        const pickup_request_payload = req.body;
        const { order_ids } = pickup_request_payload;
        const { status } = pickup_request_payload;
        const allowedStatuses = [
            "placed",
            "confirmed",
            "processing",
            "delivered",
            "cancelled"
        ];

        if (!status) {
            return res.status(400).json({
                success: false,
                message: "status is required"
            });
        }

        if (!allowedStatuses.includes(status)) {
            return res.status(400).json({
                success: false,
                message: "Invalid order status"
            });
        }

        const data = await orderService.updateOrderStatus(order_ids, status, modified_by, req.user.id, pickup_request_payload);

        return Response.success(res, "Order status updated successfully", data);
    } catch (err) {
        console.error("UPDATE ORDER STATUS ERROR:", err);
        return res.status(500).json({
            success: false,
            message: err.message || "Internal Server Error"
        });
    }
};

// =====================================
// UPDATE PAYMENT STATUS
// =====================================
exports.updatePaymentStatus = async (req, res) => {
    try {
        const { order_id } = req.params;
        const { paymentStatus } = req.body;

        const modified_by = req.user?.id || req.body.modified_by || null;

        const allowedPaymentStatuses = ["pending", "paid", "failed", "refunded", "cancelled"];

        if (!paymentStatus) {
            return res.status(400).json({
                success: false,
                message: "payment status is required"
            });
        }

        if (!allowedPaymentStatuses.includes(paymentStatus)) {
            return res.status(400).json({
                success: false,
                message: "Invalid payment status"
            });
        }

        const data = await orderService.updatePaymentStatus(order_id, paymentStatus, modified_by);

        return res.status(200).json({
            success: true,
            message: "Payment status updated successfully",
            data
        });
    } catch (err) {
        console.error("UPDATE PAYMENT STATUS ERROR:", err);
        return res.status(500).json({
            success: false,
            message: err.message || "Internal Server Error"
        });
    }
};

// =====================================
// VERIFY RAZORPAY PAYMENT
// =====================================
exports.verifyOrderPayment = async (req, res) => {
    try {
        const { order_id } = req.params;

        const {
            razorpay_order_id,
            razorpay_payment_id,
            razorpay_signature
        } = req.body;

        const modified_by = req.user?.id || req.body.modified_by || null;

        if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
            return res.status(400).json({
                success: false,
                message: "razorpay_order_id, razorpay_payment_id and razorpay_signature are required"
            });
        }

        const data = await orderService.verifyOrderPayment({
            order_id,
            razorpay_order_id,
            razorpay_payment_id,
            razorpay_signature,
            modified_by
        });

        return res.status(200).json({
            success: true,
            message: "Payment verified successfully",
            data
        });
    } catch (err) {
        console.error("VERIFY ORDER PAYMENT ERROR:", err);
        return res.status(500).json({
            success: false,
            message: err.message || "Internal Server Error"
        });
    }
};

// =====================================
// CANCEL ORDER
// =====================================
exports.cancelOrder = async (req, res) => {
    try {
        const { order_id } = req.params;
        const user_id = req.user.id;

        // Verify ownership
        const order = await orderService.getCustomerOrderById(user_id, order_id);
        if (!order) {
            return res.status(403).json({ success: false, message: "Unauthorized to cancel this order" });
        }

        if (order.order_status === 'delivered' || order.order_status === 'cancelled') {
            return res.status(400).json({ success: false, message: `Cannot cancel order in ${order.order_status} state` });
        }

        const data = await orderService.cancelOrder(order_id, user_id, order);

        return res.status(200).json({
            success: true,
            message: "Order cancelled successfully",
            data
        });
    } catch (err) {
        console.error("CANCEL ORDER ERROR:", err);
        return res.status(500).json({
            success: false,
            message: err.message || "Internal Server Error"
        });
    }
};



exports.cancelBulkOrder = async (req, res) => {
    try {
        const user_id = req.user?.id;
        const { order_ids, status } = req.body;

        if (!user_id) {
            return res.status(401).json({
                success: false,
                message: "Unauthorized user"
            });
        }

        // Validate status
        const allowedStatuses = [
            "cancelled"
        ];

        const requestedStatus = String(status || "").toLowerCase();

        if (!allowedStatuses.includes(requestedStatus)) {
            return res.status(400).json({
                success: false,
                message: "Invalid order status"
            });
        }

        // Support comma-separated IDs
        const rawIds = Array.isArray(order_ids)
            ? order_ids
            : String(order_ids || "").split(",");

        const uniqueOrderIds = [
            ...new Set(
                rawIds
                    .map(id => String(id).trim())
                    .filter(Boolean)
            )
        ];


        if (!uniqueOrderIds.length) {
            return res.status(400).json({
                success: false,
                message: "Please provide at least one order ID"
            });
        }

        const MAX_BULK_ORDERS = 50;

        if (uniqueOrderIds.length > MAX_BULK_ORDERS) {
            return res.status(400).json({
                success: false,
                message: `Maximum ${MAX_BULK_ORDERS} orders can be processed at once`
            });
        }

        const successful = [];
        const failed = [];

        const CONCURRENCY_LIMIT = 5;

        // Process in controlled batches
        for (
            let i = 0;
            i < uniqueOrderIds.length;
            i += CONCURRENCY_LIMIT
        ) {
            const batch = uniqueOrderIds.slice(
                i,
                i + CONCURRENCY_LIMIT
            );


            const results = await Promise.all(
                batch.map(async (order_id) => {
                    try {
                        // Verify ownership
                        const order = await orderService.getCustomerOrderByIdForBulkOrderCancel(
                            order_id
                        );
                        if (!order) {
                            return {
                                success: false,
                                order_id,
                                message: "Order not found or unauthorized"
                            };
                        }

                        const currentStatus = String(
                            order.order_status || ""
                        ).toLowerCase();

                        if (
                            currentStatus === "delivered" ||
                            currentStatus === "cancelled"
                        ) {
                            return {
                                success: false,
                                order_id,
                                message: `Cannot cancel order in ${currentStatus} state`
                            };
                        }

                        // Cancel order
                        const data = await orderService.cancelOrder(
                            order_id,
                            user_id,
                            order
                        );

                        return {
                            success: true,
                            order_id,
                            status: requestedStatus,
                            data
                        };

                    } catch (error) {
                        console.error(
                            `BULK CANCEL ERROR [${order_id}]:`,
                            error
                        );

                        return {
                            success: false,
                            order_id,
                            message: error.message || "Failed to cancel order"
                        };
                    }
                })
            );

            results.forEach(result => {
                if (result.success) {
                    successful.push(result);
                } else {
                    failed.push(result);
                }
            });
        }

        const summary = {
            total: uniqueOrderIds.length,
            successful: successful.length,
            failed: failed.length
        };

        return res.status(200).json({
            success: failed.length === 0,
            message:
                failed.length === 0
                    ? "All orders cancelled successfully"
                    : successful.length === 0
                        ? "No orders could be cancelled"
                        : "Some orders cancelled successfully",
            summary,
            data: {
                successful,
                failed
            }
        });

    } catch (err) {
        console.error("CANCEL BULK ORDER ERROR:", err);

        return res.status(500).json({
            success: false,
            message: "Internal Server Error"
        });
    }
};

// =====================================
// BUY NOW (PREVIEW)
// =====================================
exports.buyNow = async (req, res) => {
    try {
        const { product_id, variant_id, quantity } = req.body;

        if (!product_id) {
            return res.status(400).json({
                success: false,
                message: 'product_id is required'
            });
        }

        const data = await orderService.buyNow({
            product_id,
            variant_id,
            quantity: quantity || 1
        }, req.body);

        return res.status(200).json({
            success: true,
            message: 'Buy now preview generated',
            data
        });
    } catch (err) {
        console.error('BUY NOW ERROR:', err);
        return res.status(500).json({
            success: false,
            message: err.message || 'Internal Server Error'
        });
    }
};
