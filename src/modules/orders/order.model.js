import mongoose from "mongoose";

const timelineEventSchema = new mongoose.Schema(
  {
    status: { type: String, required: true },
    note: { type: String, default: "" },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

const orderSchema = new mongoose.Schema(
  {
    buyerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    sellerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    listingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Listing",
      required: true,
    },
    listingSnapshot: {
      title: { type: String, default: "" },
      image: { type: String, default: "" },
      price: { type: Number, default: 0 },
      condition: { type: String, default: "" },
      location: { type: String, default: "" },
    },
    amount: {
      type: Number,
      required: true,
      min: 1,
    },
    status: {
      type: String,
      enum: [
        "pending",
        "confirmed",
        "shipped",
        "delivered",
        "cancelled",
        "refunded",
      ],
      default: "pending",
      index: true,
    },
    paymentStatus: {
      type: String,
      enum: ["unpaid", "paid", "failed", "refunded"],
      default: "unpaid",
      index: true,
    },
    shippingAddress: {
      fullName: { type: String, required: true, trim: true },
      phone: { type: String, required: true, trim: true },
      street: { type: String, required: true, trim: true },
      city: { type: String, required: true, trim: true },
      postalCode: { type: String, default: "", trim: true },
      notes: { type: String, default: "", trim: true },
    },
    refundRequested: {
      type: Boolean,
      default: false,
    },
    refundReason: {
      type: String,
      default: "",
    },
    timeline: {
      type: [timelineEventSchema],
      default: [],
    },
  },
  {
    timestamps: true,
    collection: "orders",
  }
);

// Prevent double-selling a unique 1-of-1 listing via concurrent paid orders
orderSchema.index(
  { listingId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      paymentStatus: "paid",
      status: { $in: ["pending", "confirmed", "shipped", "delivered"] },
    },
  }
);
orderSchema.index({ listingId: 1, status: 1 });
orderSchema.index({ buyerId: 1, createdAt: -1 });
orderSchema.index({ sellerId: 1, paymentStatus: 1, createdAt: -1 });
orderSchema.index({ paymentStatus: 1, createdAt: -1 });

export const Order =
  mongoose.models.Order || mongoose.model("Order", orderSchema);
