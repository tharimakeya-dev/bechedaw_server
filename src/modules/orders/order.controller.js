import mongoose from "mongoose";
import { z } from "zod";
import { Order } from "./order.model.js";
import { Listing } from "../listings/listing.model.js";
import { Payment } from "../payments/payment.model.js";
import { Review } from "../reviews/review.model.js";
import { User } from "../users/user.model.js";
import { getStripe } from "../../config/stripe.js";
import { createNotification } from "../notifications/notification.service.js";
import { escapeRegex, asTrimmedString } from "../../utils/security.js";

const PAYMENT_STATUS_PRIORITY = { paid: 4, refunded: 3, pending: 2, failed: 1 };
const VALID_ORDER_STATUSES = new Set([
  "pending",
  "confirmed",
  "shipped",
  "delivered",
  "cancelled",
  "refunded",
]);
const VALID_PAYMENT_STATUSES = new Set(["unpaid", "paid", "failed", "refunded"]);

function buildPreferredPaymentMap(payments) {
  const map = new Map();
  for (const p of payments) {
    const key = p.orderId.toString();
    const existing = map.get(key);
    if (!existing) {
      map.set(key, p);
      continue;
    }
    const currScore = PAYMENT_STATUS_PRIORITY[p.status] || 0;
    const prevScore = PAYMENT_STATUS_PRIORITY[existing.status] || 0;
    if (
      currScore > prevScore ||
      (currScore === prevScore && new Date(p.createdAt) > new Date(existing.createdAt))
    ) {
      map.set(key, p);
    }
  }
  return map;
}

function redactUnpaidCounterparty(order) {
  if (order.paymentStatus === "paid" || order.paymentStatus === "refunded") {
    return order;
  }
  const cloned = { ...order };
  if (cloned.sellerId && typeof cloned.sellerId === "object") {
    const { phone: _p, address: _a, email: _e, ...safeSeller } = cloned.sellerId;
    cloned.sellerId = safeSeller;
  }
  if (cloned.buyerId && typeof cloned.buyerId === "object") {
    const { phone: _p, address: _a, email: _e, ...safeBuyer } = cloned.buyerId;
    cloned.buyerId = safeBuyer;
  }
  return cloned;
}

export const createOrderSchema = z.object({
  listingId: z.string().trim().min(1, "Listing ID is required"),
  shippingAddress: z.object({
    fullName: z.string().trim().min(2, "Full name is required").max(100),
    phone: z.string().trim().min(6, "Phone number is required").max(30),
    street: z.string().trim().min(4, "Street address is required").max(250),
    city: z.string().trim().min(2, "City is required").max(80),
    postalCode: z.string().trim().max(20).optional().default(""),
    notes: z.string().trim().max(300).optional().default(""),
  }),
});

export const refundRequestSchema = z.object({
  reason: z.string().trim().min(5, "Please explain why you need a refund").max(500),
});

export async function createOrder(req, res, next) {
  try {
    const { listingId, shippingAddress } = req.body;
    if (!mongoose.Types.ObjectId.isValid(listingId)) {
      return res.status(400).json({ success: false, message: "Invalid listing ID." });
    }

    // Retrieve authoritative listing price & availability strictly from database
    const listing = await Listing.findById(listingId);
    if (!listing || listing.isDeleted) {
      return res.status(404).json({ success: false, message: "Listing not found." });
    }

    if (!["active", "approved"].includes(listing.status)) {
      return res.status(400).json({
        success: false,
        message: "This item is no longer available for purchase.",
      });
    }

    if (listing.sellerId.toString() === req.user.id) {
      return res.status(400).json({
        success: false,
        message: "You cannot purchase your own listing.",
      });
    }

    // Check if an already paid order exists for this listing
    const existingPaidOrder = await Order.findOne({
      listingId: listing._id,
      paymentStatus: "paid",
      status: { $nin: ["cancelled", "refunded"] },
    }).lean();

    if (existingPaidOrder) {
      return res.status(409).json({
        success: false,
        message: "This listing has already been purchased by another buyer.",
      });
    }

    const order = await Order.create({
      buyerId: req.user._id,
      sellerId: listing.sellerId,
      listingId: listing._id,
      listingSnapshot: {
        title: listing.title,
        image: listing.images?.[0] || "",
        price: listing.price,
        condition: listing.condition,
        location: listing.location,
      },
      amount: listing.price, // Strictly DB price
      status: "pending",
      paymentStatus: "unpaid",
      shippingAddress,
      timeline: [
        {
          status: "pending",
          note: "Order created. Awaiting secure payment.",
          at: new Date(),
        },
      ],
    });

    res.status(201).json({
      success: true,
      message: "Order created. Proceed to payment.",
      data: order,
    });
  } catch (err) {
    next(err);
  }
}

export async function getMyOrders(req, res, next) {
  try {
    const orders = await Order.find({ buyerId: req.user._id })
      .populate("listingId", "title images price condition location status")
      .populate("sellerId", "name businessName email phone profileImage image")
      .sort({ createdAt: -1 })
      .lean();

    const orderIds = orders.map((o) => o._id);
    const [reviews, payments] = await Promise.all([
      Review.find({ orderId: { $in: orderIds } }).lean(),
      Payment.find({ orderId: { $in: orderIds } }).lean(),
    ]);

    const reviewMap = new Map(reviews.map((r) => [r.orderId.toString(), r]));
    const paymentMap = buildPreferredPaymentMap(payments);

    const enriched = orders.map((order) =>
      redactUnpaidCounterparty({
        ...order,
        review: reviewMap.get(order._id.toString()) || null,
        payment: paymentMap.get(order._id.toString()) || null,
      })
    );

    res.json({ success: true, data: enriched });
  } catch (err) {
    next(err);
  }
}

export async function getMySales(req, res, next) {
  try {
    const orders = await Order.find({ sellerId: req.user._id })
      .populate("listingId", "title images price condition")
      .populate("buyerId", "name email phone profileImage image")
      .sort({ createdAt: -1 })
      .lean();

    const orderIds = orders.map((o) => o._id);
    const payments = await Payment.find({ orderId: { $in: orderIds } }).lean();
    const paymentMap = buildPreferredPaymentMap(payments);

    const enriched = orders.map((o) =>
      redactUnpaidCounterparty({
        ...o,
        payment: paymentMap.get(o._id.toString()) || null,
      })
    );

    res.json({ success: true, data: enriched });
  } catch (err) {
    next(err);
  }
}

export async function getOrderById(req, res, next) {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid order ID." });
    }

    const order = await Order.findById(id)
      .populate("listingId", "title images price condition location categoryId")
      .populate("buyerId", "name email phone profileImage image")
      .populate(
        "sellerId",
        "name businessName email phone profileImage image"
      )
      .lean();

    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found." });
    }

    const isOwner =
      order.buyerId?._id?.toString() === req.user.id ||
      order.sellerId?._id?.toString() === req.user.id;

    if (!isOwner && req.user.role !== "admin") {
      return res.status(403).json({
        success: false,
        message: "You do not have permission to view this order.",
      });
    }

    const safeOrder =
      req.user.role === "admin" ? order : redactUnpaidCounterparty(order);

    const [payment, review] = await Promise.all([
      Payment.findOne({ orderId: order._id }).sort({ createdAt: -1 }).lean(),
      Review.findOne({ orderId: order._id }).lean(),
    ]);

    res.json({
      success: true,
      data: {
        ...safeOrder,
        payment,
        review,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function markOrderShipped(req, res, next) {
  try {
    const { id } = req.params;
    const order = await Order.findById(id);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found." });
    }

    if (
      order.sellerId.toString() !== req.user.id &&
      req.user.role !== "admin"
    ) {
      return res.status(403).json({
        success: false,
        message: "Only the seller can mark this order as shipped.",
      });
    }

    if (order.paymentStatus !== "paid" || order.status !== "confirmed") {
      return res.status(400).json({
        success: false,
        message: "Only paid and confirmed orders can be marked as shipped.",
      });
    }

    order.status = "shipped";
    order.timeline.push({
      status: "shipped",
      note: "Seller shipped the item.",
      at: new Date(),
    });
    await order.save();

    await createNotification({
      userId: order.buyerId,
      title: "Your Order Has Shipped!",
      message: `Your order for "${order.listingSnapshot?.title || "item"}" is on its way.`,
      type: "order_status",
      link: `/dashboard/user/orders/${order._id}`,
    });

    res.json({
      success: true,
      message: "Order marked as shipped.",
      data: order,
    });
  } catch (err) {
    next(err);
  }
}

export async function markOrderDelivered(req, res, next) {
  try {
    const { id } = req.params;
    const order = await Order.findById(id);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found." });
    }

    const isBuyer = order.buyerId.toString() === req.user.id;
    const isSeller = order.sellerId.toString() === req.user.id;
    const isAdmin = req.user.role === "admin";

    if (!isBuyer && !isSeller && !isAdmin) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to update this order.",
      });
    }

    if (order.paymentStatus !== "paid" || order.status !== "shipped") {
      return res.status(400).json({
        success: false,
        message: "Only shipped orders can be marked as delivered.",
      });
    }

    order.status = "delivered";
    order.timeline.push({
      status: "delivered",
      note: isBuyer
        ? "Buyer confirmed receipt and marked order as delivered."
        : isSeller
        ? "Seller confirmed item delivery."
        : "Administrator confirmed item delivery.",
      at: new Date(),
    });
    await order.save();

    const notifyTarget = isBuyer ? order.sellerId : order.buyerId;
    await createNotification({
      userId: notifyTarget,
      title: "Order Delivered",
      message: `Order for "${order.listingSnapshot?.title || "item"}" has been marked as delivered.`,
      type: "order_status",
      link: isBuyer
        ? "/dashboard/seller/sales"
        : `/dashboard/user/orders/${order._id}`,
    });

    res.json({
      success: true,
      message: "Order marked as delivered! Buyer can now leave a review.",
      data: order,
    });
  } catch (err) {
    next(err);
  }
}

export async function cancelUnpaidOrder(req, res, next) {
  try {
    const { id } = req.params;
    const order = await Order.findById(id);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found." });
    }

    if (
      order.buyerId.toString() !== req.user.id &&
      req.user.role !== "admin"
    ) {
      return res.status(403).json({
        success: false,
        message: "You can only cancel your own orders.",
      });
    }

    if (order.status !== "pending" || order.paymentStatus !== "unpaid") {
      return res.status(400).json({
        success: false,
        message:
          order.paymentStatus === "paid"
            ? "Paid orders cannot be directly cancelled. Please request a refund."
            : "Only pending unpaid orders can be cancelled.",
      });
    }

    order.status = "cancelled";
    order.timeline.push({
      status: "cancelled",
      note: "Order cancelled prior to payment.",
      at: new Date(),
    });
    await order.save();

    res.json({
      success: true,
      message: "Order cancelled successfully.",
      data: order,
    });
  } catch (err) {
    next(err);
  }
}

export async function requestRefund(req, res, next) {
  try {
    const { id } = req.params;
    const { reason } = req.body;
    const order = await Order.findById(id);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found." });
    }

    if (order.buyerId.toString() !== req.user.id) {
      return res.status(403).json({
        success: false,
        message: "Only the buyer can request a refund.",
      });
    }

    if (
      order.paymentStatus !== "paid" ||
      !["confirmed", "shipped", "delivered"].includes(order.status)
    ) {
      return res.status(400).json({
        success: false,
        message: "Refund can only be requested for active paid orders.",
      });
    }

    if (order.refundRequested) {
      return res.status(409).json({
        success: false,
        message: "A refund request has already been submitted for this order.",
      });
    }

    order.refundRequested = true;
    order.refundReason = reason;
    order.timeline.push({
      status: "refund_requested",
      note: `Buyer requested refund: ${reason}`,
      at: new Date(),
    });
    await order.save();

    await createNotification({
      userId: order.sellerId,
      title: "Refund Requested by Buyer",
      message: `Buyer requested a refund for "${order.listingSnapshot?.title || "item"}". An administrator will review.`,
      type: "order_status",
      link: "/dashboard/seller/sales",
    });

    res.json({
      success: true,
      message: "Refund request submitted for admin review.",
      data: order,
    });
  } catch (err) {
    next(err);
  }
}

// --- Admin Order Management ---

export async function adminListOrders(req, res, next) {
  try {
    const search = asTrimmedString(req.query.search, 100);
    const status = asTrimmedString(req.query.status, 30);
    const paymentStatus = asTrimmedString(req.query.paymentStatus, 30);
    const startDate = asTrimmedString(req.query.startDate, 40);
    const endDate = asTrimmedString(req.query.endDate, 40);

    const filter = {};
    if (status && VALID_ORDER_STATUSES.has(status)) filter.status = status;
    if (paymentStatus && VALID_PAYMENT_STATUSES.has(paymentStatus)) {
      filter.paymentStatus = paymentStatus;
    }

    if (startDate || endDate) {
      const dateFilter = {};
      if (startDate) {
        const start = new Date(startDate);
        if (!Number.isNaN(start.getTime())) dateFilter.$gte = start;
      }
      if (endDate) {
        const end = new Date(endDate);
        if (!Number.isNaN(end.getTime())) {
          end.setHours(23, 59, 59, 999);
          dateFilter.$lte = end;
        }
      }
      if (Object.keys(dateFilter).length > 0) {
        filter.createdAt = dateFilter;
      }
    }

    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      const orConditions = [];
      if (/^[0-9a-fA-F]{24}$/.test(search)) {
        orConditions.push({ _id: new mongoose.Types.ObjectId(search) });
      }
      const matchedUsers = await User.find({
        $or: [{ name: rx }, { email: rx }],
      })
        .select("_id")
        .lean();
      if (matchedUsers.length > 0) {
        const ids = matchedUsers.map((u) => u._id);
        orConditions.push({ buyerId: { $in: ids } }, { sellerId: { $in: ids } });
      }
      orConditions.push({ "listingSnapshot.title": rx });
      filter.$or = orConditions;
    }

    const orders = await Order.find(filter)
      .populate("buyerId", "name email")
      .populate("sellerId", "name businessName email")
      .populate("listingId", "title images price")
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();

    res.json({ success: true, data: orders });
  } catch (err) {
    next(err);
  }
}

export async function adminRefundOrder(req, res, next) {
  try {
    const { id } = req.params;
    const order = await Order.findById(id);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found." });
    }

    if (order.paymentStatus !== "paid" || order.status === "refunded") {
      return res.status(400).json({
        success: false,
        message: "Only paid, non-refunded orders can be refunded.",
      });
    }

    const payment = await Payment.findOne({
      orderId: order._id,
      status: "paid",
    });

    const previousStatus = order.status;

    // Issue real Stripe refund if payment_intent exists; fail loudly on Stripe errors
    const stripe = getStripe();
    let stripeRefundId = "";
    if (stripe && payment?.gatewayResponse?.payment_intent) {
      try {
        const refund = await stripe.refunds.create(
          { payment_intent: payment.gatewayResponse.payment_intent },
          { idempotencyKey: `refund_${order._id.toString()}` }
        );
        stripeRefundId = refund.id;
      } catch (stripeErr) {
        if (stripeErr?.code !== "charge_already_refunded") {
          return res.status(502).json({
            success: false,
            message: `Stripe refund failed: ${stripeErr.message}. Order status was not changed.`,
          });
        }
      }
    }

    if (payment) {
      payment.status = "refunded";
      if (stripeRefundId) {
        payment.gatewayResponse = {
          ...(payment.gatewayResponse || {}),
          refund_id: stripeRefundId,
        };
      }
      await payment.save();
    }

    order.status = "refunded";
    order.paymentStatus = "refunded";
    order.refundRequested = false;
    order.timeline.push({
      status: "refunded",
      note: stripeRefundId
        ? `Refund processed by administrator (Stripe Refund: ${stripeRefundId}).`
        : "Refund processed by administrator.",
      at: new Date(),
    });
    await order.save();

    // Only restore listing if it is not deleted and the item was not already delivered
    if (previousStatus !== "delivered") {
      await Listing.updateOne(
        { _id: order.listingId, status: "sold", isDeleted: { $ne: true } },
        { $set: { status: "active" } }
      );
    }

    await Promise.all([
      createNotification({
        userId: order.buyerId,
        title: "Refund Processed",
        message: `Your order for "${order.listingSnapshot?.title || "item"}" has been refunded.`,
        type: "order_status",
        link: `/dashboard/user/orders/${order._id}`,
      }),
      createNotification({
        userId: order.sellerId,
        title: "Order Refunded by Admin",
        message: `Order for "${order.listingSnapshot?.title || "item"}" was refunded by an admin.`,
        type: "order_status",
        link: "/dashboard/seller/sales",
      }),
    ]);

    res.json({
      success: true,
      message: "Order refunded successfully.",
      data: order,
    });
  } catch (err) {
    next(err);
  }
}
