import crypto from "crypto";
import mongoose from "mongoose";
import { z } from "zod";
import { Payment } from "./payment.model.js";
import { Order } from "../orders/order.model.js";
import { Listing } from "../listings/listing.model.js";
import { getStripe } from "../../config/stripe.js";
import { env } from "../../config/env.js";
import { createNotification } from "../notifications/notification.service.js";
import { escapeRegex, asTrimmedString } from "../../utils/security.js";

export const createCheckoutSchema = z.object({
  orderId: z.string().trim().min(1, "Order ID is required"),
});

export const verifySessionSchema = z.object({
  sessionId: z.string().trim().min(5, "Stripe session ID is required"),
});

function generateTransactionId() {
  const randomPart = crypto.randomBytes(4).toString("hex").toUpperCase();
  return `BCH-${Date.now()}-${randomPart}`;
}

export async function createCheckoutSession(req, res, next) {
  try {
    const stripe = getStripe();
    if (!stripe) {
      return res.status(503).json({
        success: false,
        message:
          "Stripe payment gateway is not configured on the server yet. Please add STRIPE_SECRET_KEY.",
      });
    }

    const { orderId } = req.body;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({ success: false, message: "Invalid order ID." });
    }

    // Retrieve authoritative order & listing from DB (never trust frontend amounts)
    const order = await Order.findById(orderId).populate("listingId");
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found." });
    }

    if (order.buyerId.toString() !== req.user.id) {
      return res.status(403).json({
        success: false,
        message: "You can only pay for your own orders.",
      });
    }

    if (["cancelled", "refunded"].includes(order.status)) {
      return res.status(400).json({
        success: false,
        message: "Cannot initiate payment for a cancelled or refunded order.",
      });
    }

    if (order.paymentStatus === "paid") {
      return res.status(409).json({
        success: false,
        message: "This order has already been paid.",
      });
    }

    // Prevent duplicate payment processing
    const existingPaidPayment = await Payment.findOne({
      orderId: order._id,
      status: "paid",
    }).lean();
    if (existingPaidPayment) {
      return res.status(409).json({
        success: false,
        message: "A successful payment already exists for this order.",
      });
    }

    // Verify listing is still available
    const listing = await Listing.findById(order.listingId?._id || order.listingId);
    if (!listing || listing.isDeleted || !["active", "approved"].includes(listing.status)) {
      return res.status(400).json({
        success: false,
        message: "This listing is no longer available for purchase.",
      });
    }

    // Always use DB listing price as authoritative final amount
    const authoritativeAmount = listing.price;
    if (order.amount !== authoritativeAmount) {
      order.amount = authoritativeAmount;
      await order.save();
    }

    const transactionId = generateTransactionId();
    const productImages = (listing.images || [])
      .filter((img) => /^https?:\/\//i.test(img))
      .slice(0, 1);

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      customer_email: req.user.email,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: "bdt",
            unit_amount: Math.round(authoritativeAmount * 100),
            product_data: {
              name: listing.title,
              description: `Condition: ${listing.condition} | Location: ${listing.location}`,
              ...(productImages.length > 0 ? { images: productImages } : {}),
            },
          },
        },
      ],
      metadata: {
        orderId: order._id.toString(),
        buyerId: req.user.id,
        sellerId: order.sellerId.toString(),
        listingId: listing._id.toString(),
        transactionId,
      },
      success_url: `${env.clientUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${env.clientUrl}/payment/cancel?orderId=${order._id.toString()}`,
    });

    await Payment.create({
      orderId: order._id,
      buyerId: order.buyerId,
      sellerId: order.sellerId,
      transactionId,
      stripeSessionId: session.id,
      amount: authoritativeAmount,
      method: "stripe",
      status: "pending",
      gatewayResponse: {
        sessionId: session.id,
        currency: "bdt",
      },
    });

    res.json({
      success: true,
      data: {
        checkoutUrl: session.url,
        sessionId: session.id,
        transactionId,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function verifyCheckoutSession(req, res, next) {
  try {
    const stripe = getStripe();
    if (!stripe) {
      return res.status(503).json({
        success: false,
        message: "Stripe is not configured on the server.",
      });
    }

    const { sessionId } = req.body;
    const session = await stripe.checkout.sessions.retrieve(sessionId);

    if (!session) {
      return res
        .status(404)
        .json({ success: false, message: "Payment session not found." });
    }

    const orderId = session.metadata?.orderId;
    const buyerId = session.metadata?.buyerId;

    if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid payment metadata." });
    }

    if (buyerId !== req.user.id && req.user.role !== "admin") {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to verify this payment.",
      });
    }

    // Shared idempotent, race-safe fulfillment helper for both verify-session and webhook
    const result = await fulfillPaidCheckoutSession({ session, stripe });
    if (!result.ok) {
      return res
        .status(result.statusCode || 400)
        .json({ success: false, message: result.message });
    }

    res.json({
      success: true,
      ...(result.alreadyVerified ? { alreadyVerified: true } : {}),
      message: result.message,
      data: { order: result.order, payment: result.payment },
    });
  } catch (err) {
    next(err);
  }
}

async function fulfillPaidCheckoutSession({ session, stripe }) {
  const orderId = session.metadata?.orderId;
  if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
    return { ok: false, statusCode: 400, message: "Invalid payment metadata." };
  }

  const order = await Order.findById(orderId);
  if (!order) {
    return { ok: false, statusCode: 404, message: "Order not found." };
  }

  // Prevent resurrecting already-refunded or cancelled orders
  if (
    ["cancelled", "refunded"].includes(order.status) ||
    order.paymentStatus === "refunded"
  ) {
    return {
      ok: false,
      statusCode: 409,
      message: "This order has already been cancelled or refunded.",
    };
  }

  // Idempotent handling: if already paid, return success cleanly without double-writing
  if (order.paymentStatus === "paid") {
    const existingPayment = await Payment.findOne({
      orderId: order._id,
      status: "paid",
    }).lean();

    return {
      ok: true,
      alreadyVerified: true,
      message: "Payment already verified.",
      order,
      payment: existingPayment,
    };
  }

  const existingSessionPayment = await Payment.findOne({
    stripeSessionId: session.id,
  });
  if (existingSessionPayment?.status === "refunded") {
    return {
      ok: false,
      statusCode: 409,
      message: "This payment session was already refunded.",
    };
  }

  if (session.payment_status !== "paid") {
    // Only mark failed if session actually expired; keep open sessions pending
    if (session.status === "expired") {
      await Payment.updateOne(
        { stripeSessionId: session.id, status: "pending" },
        {
          $set: {
            status: "failed",
            gatewayResponse: {
              id: session.id,
              payment_status: session.payment_status,
              status: session.status,
            },
          },
        }
      );
    }

    return {
      ok: false,
      statusCode: 400,
      message: "Payment has not been completed yet.",
    };
  }

  // Verify currency & authoritative amount (in paisa)
  if (session.currency && session.currency.toLowerCase() !== "bdt") {
    return {
      ok: false,
      statusCode: 400,
      message: "Unexpected payment currency.",
    };
  }

  const expectedAmount = existingSessionPayment?.amount ?? order.amount;
  const expectedPaisa = Math.round(expectedAmount * 100);
  if (session.amount_total !== expectedPaisa) {
    return {
      ok: false,
      statusCode: 400,
      message: "Payment amount verification mismatch.",
    };
  }

  // Atomically claim the 1-of-1 listing so two concurrent buyers cannot both purchase it
  const claimedListing = await Listing.findOneAndUpdate(
    {
      _id: order.listingId,
      isDeleted: { $ne: true },
      status: { $in: ["active", "approved"] },
    },
    { $set: { status: "sold", isFeatured: false } },
    { new: true }
  );

  if (!claimedListing) {
    // Another buyer already claimed this item — refund the losing payment automatically
    if (stripe && session.payment_intent) {
      try {
        await stripe.refunds.create(
          { payment_intent: session.payment_intent },
          { idempotencyKey: `race_refund_${session.id}` }
        );
      } catch (refundErr) {
        console.error("Auto-refund after listing race failed:", refundErr.message);
      }
    }

    if (existingSessionPayment) {
      existingSessionPayment.status = "refunded";
      await existingSessionPayment.save();
    }

    await Order.updateOne(
      { _id: order._id, paymentStatus: "unpaid" },
      {
        $set: { status: "refunded", paymentStatus: "refunded" },
        $push: {
          timeline: {
            status: "refunded",
            note: "Item was purchased by another buyer moments earlier. Payment automatically refunded.",
            at: new Date(),
          },
        },
      }
    );

    return {
      ok: false,
      statusCode: 409,
      message:
        "This item was just sold to another buyer. Your payment has been automatically refunded.",
    };
  }

  const transactionId =
    existingSessionPayment?.transactionId ||
    session.metadata?.transactionId ||
    generateTransactionId();

  // Atomically transition order from unpaid -> paid (prevents concurrent verification duplicates)
  const confirmedOrder = await Order.findOneAndUpdate(
    { _id: order._id, paymentStatus: "unpaid", status: "pending" },
    {
      $set: {
        paymentStatus: "paid",
        status: "confirmed",
        amount: expectedAmount,
      },
      $push: {
        timeline: {
          status: "confirmed",
          note: `Payment verified via Stripe (Txn: ${transactionId}).`,
          at: new Date(),
        },
      },
    },
    { new: true }
  );

  if (!confirmedOrder) {
    const latestOrder = await Order.findById(order._id).lean();
    const existingPayment = await Payment.findOne({
      orderId: order._id,
      status: "paid",
    }).lean();
    return {
      ok: true,
      alreadyVerified: true,
      message: "Payment already verified.",
      order: latestOrder || order,
      payment: existingPayment,
    };
  }

  // Update or create paid payment record
  let payment = existingSessionPayment;
  if (payment) {
    payment.status = "paid";
    payment.gatewayResponse = {
      id: session.id,
      payment_intent: session.payment_intent,
      payment_status: session.payment_status,
      amount_total: session.amount_total,
      currency: session.currency,
      customer_email: session.customer_email,
    };
    await payment.save();
  } else {
    payment = await Payment.create({
      orderId: confirmedOrder._id,
      buyerId: confirmedOrder.buyerId,
      sellerId: confirmedOrder.sellerId,
      transactionId,
      stripeSessionId: session.id,
      amount: expectedAmount,
      method: "stripe",
      status: "paid",
      gatewayResponse: {
        id: session.id,
        payment_intent: session.payment_intent,
        payment_status: session.payment_status,
        amount_total: session.amount_total,
        currency: session.currency,
      },
    });
  }

  // Notify buyer and seller
  await Promise.all([
    createNotification({
      userId: confirmedOrder.buyerId,
      title: "Payment Successful!",
      message: `Your payment of BDT ${confirmedOrder.amount.toLocaleString()} for "${confirmedOrder.listingSnapshot?.title}" was confirmed.`,
      type: "payment_success",
      link: `/dashboard/user/orders/${confirmedOrder._id}`,
    }),
    createNotification({
      userId: confirmedOrder.sellerId,
      title: "New Paid Order Received!",
      message: `Your listing "${confirmedOrder.listingSnapshot?.title}" has been purchased! Please prepare shipment.`,
      type: "order_placed",
      link: "/dashboard/seller/sales",
    }),
  ]);

  return {
    ok: true,
    alreadyVerified: false,
    message: "Payment verified and order confirmed!",
    order: confirmedOrder,
    payment,
  };
}

export async function handleStripeWebhook(req, res) {
  try {
    const stripe = getStripe();
    if (!stripe || !env.stripeWebhookSecret) {
      return res.status(503).json({
        success: false,
        message: "Stripe webhook is not configured.",
      });
    }

    const signature = req.headers["stripe-signature"];
    if (!signature) {
      return res
        .status(400)
        .json({ success: false, message: "Missing stripe-signature header." });
    }

    let event;
    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        signature,
        env.stripeWebhookSecret
      );
    } catch (sigErr) {
      return res.status(400).json({
        success: false,
        message: `Webhook signature verification failed: ${sigErr.message}`,
      });
    }

    if (event.type === "checkout.session.completed") {
      const session = event.data.object;
      await fulfillPaidCheckoutSession({ session, stripe });
    } else if (event.type === "checkout.session.expired") {
      const session = event.data.object;
      await Payment.updateOne(
        { stripeSessionId: session.id, status: "pending" },
        { $set: { status: "failed" } }
      );
    } else if (event.type === "charge.refunded") {
      const charge = event.data.object;
      const paymentIntentId = charge.payment_intent;
      if (paymentIntentId) {
        const payment = await Payment.findOne({
          "gatewayResponse.payment_intent": paymentIntentId,
        });
        if (payment && payment.status !== "refunded") {
          payment.status = "refunded";
          await payment.save();
          await Order.updateOne(
            { _id: payment.orderId, paymentStatus: "paid" },
            {
              $set: { status: "refunded", paymentStatus: "refunded" },
              $push: {
                timeline: {
                  status: "refunded",
                  note: "Refund synced via Stripe webhook.",
                  at: new Date(),
                },
              },
            }
          );
        }
      }
    }

    return res.json({ received: true });
  } catch (err) {
    console.error("[Stripe Webhook Error]", err);
    return res.status(500).json({ success: false, message: "Webhook handler error." });
  }
}

export async function getMyPayments(req, res, next) {
  try {
    const payments = await Payment.find({ buyerId: req.user._id })
      .populate("orderId", "status listingSnapshot createdAt")
      .populate("sellerId", "name businessName email")
      .sort({ createdAt: -1 })
      .lean();

    res.json({ success: true, data: payments });
  } catch (err) {
    next(err);
  }
}

export async function getSellerPayments(req, res, next) {
  try {
    const payments = await Payment.find({ sellerId: req.user._id })
      .populate("orderId", "status listingSnapshot createdAt")
      .populate("buyerId", "name email")
      .sort({ createdAt: -1 })
      .lean();

    res.json({ success: true, data: payments });
  } catch (err) {
    next(err);
  }
}

export async function adminListTransactions(req, res, next) {
  try {
    const status = asTrimmedString(req.query.status, 30);
    const search = asTrimmedString(req.query.search, 100);
    const filter = {};
    if (["pending", "paid", "failed", "refunded"].includes(status)) {
      filter.status = status;
    }
    if (search) {
      filter.transactionId = new RegExp(escapeRegex(search), "i");
    }

    const [transactions, revenueAgg] = await Promise.all([
      Payment.find(filter)
        .populate("orderId", "status listingSnapshot")
        .populate("buyerId", "name email")
        .populate("sellerId", "name businessName email")
        .sort({ createdAt: -1 })
        .lean(),
      Payment.aggregate([
        {
          $group: {
            _id: "$status",
            totalAmount: { $sum: "$amount" },
            count: { $sum: 1 },
          },
        },
      ]),
    ]);

    const summary = {
      paidRevenue: 0,
      paidCount: 0,
      refundedAmount: 0,
      pendingCount: 0,
      failedCount: 0,
    };
    for (const row of revenueAgg) {
      if (row._id === "paid") {
        summary.paidRevenue = row.totalAmount;
        summary.paidCount = row.count;
      } else if (row._id === "refunded") {
        summary.refundedAmount = row.totalAmount;
      } else if (row._id === "pending") {
        summary.pendingCount = row.count;
      } else if (row._id === "failed") {
        summary.failedCount = row.count;
      }
    }

    res.json({ success: true, data: transactions, summary });
  } catch (err) {
    next(err);
  }
}
