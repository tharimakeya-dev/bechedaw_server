import mongoose from "mongoose";
import { z } from "zod";
import { User } from "./user.model.js";
import { Listing } from "../listings/listing.model.js";
import { Order } from "../orders/order.model.js";
import { SellerApplication } from "../sellerApplications/sellerApplication.model.js";
import { createNotification } from "../notifications/notification.service.js";
import { getNativeDb } from "../../config/db.js";
import { escapeRegex, asTrimmedString } from "../../utils/security.js";

export const adminUpdateSellerStatusSchema = z.object({
  sellerStatus: z.enum(["approved", "rejected", "pending"]),
  reason: z.string().trim().max(500).optional().default(""),
});

async function revokeUserSessions(userId) {
  try {
    const db = getNativeDb();
    const idStr = userId.toString();
    await db.collection("session").deleteMany({
      $or: [{ userId: idStr }, { userId }],
    });
  } catch (err) {
    console.warn("Could not revoke sessions for user:", err.message);
  }
}

export const updateProfileSchema = z.object({
  name: z.string().trim().min(2, "Name must be at least 2 characters").max(80).optional(),
  profileImage: z.string().trim().max(1000).optional(),
  phone: z.string().trim().max(30).optional(),
  address: z.string().trim().max(300).optional(),
  businessName: z.string().trim().max(120).optional(),
  businessDescription: z.string().trim().max(1000).optional(),
});

export async function getMyProfile(req, res, next) {
  try {
    const user = await User.findById(req.user._id).lean();
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found." });
    }

    const latestApplication = await SellerApplication.findOne({
      userId: req.user._id,
    })
      .sort({ createdAt: -1 })
      .lean();

    res.json({
      success: true,
      data: {
        ...user,
        id: user._id.toString(),
        profileImage: user.profileImage || user.image || "",
        latestApplication,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function updateMyProfile(req, res, next) {
  try {
    const allowed = {};
    const fields = ["name", "phone", "address"];
    for (const f of fields) {
      if (req.body[f] !== undefined) allowed[f] = req.body[f];
    }

    if (req.body.profileImage !== undefined) {
      allowed.profileImage = req.body.profileImage;
      allowed.image = req.body.profileImage;
    }

    if (req.user.role === "seller" || req.user.role === "admin") {
      if (req.body.businessName !== undefined) {
        allowed.businessName = req.body.businessName;
      }
      if (req.body.businessDescription !== undefined) {
        allowed.businessDescription = req.body.businessDescription;
      }
    }

    const updated = await User.findByIdAndUpdate(
      req.user._id,
      { $set: allowed },
      { new: true, runValidators: true }
    ).lean();

    if (!updated) {
      return res.status(404).json({ success: false, message: "User not found." });
    }

    res.json({
      success: true,
      message: "Profile updated successfully.",
      data: {
        ...updated,
        id: updated._id.toString(),
        profileImage: updated.profileImage || updated.image || "",
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function getWishlist(req, res, next) {
  try {
    const user = await User.findById(req.user._id)
      .populate({
        path: "wishlist",
        match: {
          isDeleted: { $ne: true },
          status: { $in: ["active", "approved", "sold"] },
        },
        populate: [
          { path: "categoryId", select: "name" },
          { path: "sellerId", select: "name businessName profileImage image" },
        ],
      })
      .lean();

    const items = (user?.wishlist || []).filter(Boolean);
    res.json({ success: true, data: items });
  } catch (err) {
    next(err);
  }
}

export async function toggleWishlist(req, res, next) {
  try {
    const { listingId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(listingId)) {
      return res.status(400).json({ success: false, message: "Invalid listing ID." });
    }

    const user = await User.findById(req.user._id);
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found." });
    }

    const exists = user.wishlist.some((id) => id.toString() === listingId);

    if (exists) {
      await User.updateOne(
        { _id: req.user._id },
        { $pull: { wishlist: new mongoose.Types.ObjectId(listingId) } }
      );
      const updated = await User.findById(req.user._id).select("wishlist").lean();
      return res.json({
        success: true,
        wishlisted: false,
        wishlist: updated?.wishlist || [],
        message: "Removed from wishlist.",
      });
    }

    // Only public active/approved listings can be added (prevents pending/rejected IDOR)
    const listing = await Listing.findOne({
      _id: listingId,
      isDeleted: { $ne: true },
      status: { $in: ["active", "approved"] },
    }).lean();

    if (!listing) {
      return res
        .status(404)
        .json({ success: false, message: "Listing not found or unavailable." });
    }

    if (user.wishlist.length >= 200) {
      return res.status(400).json({
        success: false,
        message: "Wishlist limit reached (200 items). Remove an item first.",
      });
    }

    await User.updateOne(
      { _id: req.user._id },
      { $addToSet: { wishlist: listing._id } }
    );
    const updated = await User.findById(req.user._id).select("wishlist").lean();

    res.json({
      success: true,
      wishlisted: true,
      wishlist: updated?.wishlist || [],
      message: "Saved to wishlist.",
    });
  } catch (err) {
    next(err);
  }
}

// --- Admin User Management ---

export async function adminListUsers(req, res, next) {
  try {
    const search = asTrimmedString(req.query.search, 100);
    const banned = asTrimmedString(req.query.banned, 10);
    const match = { role: "user" };

    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      match.$or = [{ name: rx }, { email: rx }];
    }
    if (banned === "true") match.isBanned = true;
    if (banned === "false") match.isBanned = { $ne: true };

    const users = await User.aggregate([
      { $match: match },
      { $sort: { createdAt: -1 } },
      { $limit: 200 },
      {
        $lookup: {
          from: "orders",
          let: { uid: "$_id" },
          pipeline: [
            { $match: { $expr: { $eq: ["$buyerId", "$$uid"] } } },
            {
              $group: {
                _id: null,
                orderCount: { $sum: 1 },
                totalSpent: {
                  $sum: {
                    $cond: [{ $eq: ["$paymentStatus", "paid"] }, "$amount", 0],
                  },
                },
              },
            },
          ],
          as: "orderStats",
        },
      },
      {
        $project: {
          name: 1,
          email: 1,
          profileImage: {
            $cond: [
              { $gt: [{ $strLenCP: { $ifNull: ["$profileImage", ""] } }, 0] },
              "$profileImage",
              { $ifNull: ["$image", ""] },
            ],
          },
          phone: 1,
          address: 1,
          role: 1,
          sellerStatus: 1,
          isBanned: 1,
          createdAt: 1,
          orderCount: {
            $ifNull: [{ $arrayElemAt: ["$orderStats.orderCount", 0] }, 0],
          },
          totalSpent: {
            $ifNull: [{ $arrayElemAt: ["$orderStats.totalSpent", 0] }, 0],
          },
        },
      },
    ]);

    res.json({ success: true, data: users });
  } catch (err) {
    next(err);
  }
}

export async function adminGetUserDetails(req, res, next) {
  try {
    const { id } = req.params;
    const user = await User.findById(id).lean();
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found." });
    }

    const orders = await Order.find({ buyerId: id })
      .populate("listingId", "title images price")
      .populate("sellerId", "name businessName email")
      .sort({ createdAt: -1 })
      .lean();

    res.json({
      success: true,
      data: {
        user: {
          ...user,
          profileImage: user.profileImage || user.image || "",
        },
        orders,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function adminToggleBanUser(req, res, next) {
  try {
    const { id } = req.params;
    if (id === req.user.id) {
      return res
        .status(400)
        .json({ success: false, message: "You cannot ban your own account." });
    }

    const user = await User.findById(id);
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found." });
    }
    if (user.role === "admin") {
      return res
        .status(403)
        .json({ success: false, message: "Admin accounts cannot be banned." });
    }

    user.isBanned = !user.isBanned;
    await user.save();

    if (user.isBanned) {
      // Unfeature & pull active listings off storefront and revoke active BetterAuth sessions
      await Promise.all([
        Listing.updateMany(
          { sellerId: user._id, status: { $in: ["active", "approved"] }, isDeleted: { $ne: true } },
          { $set: { status: "rejected", isFeatured: false, rejectionReason: "Seller account suspended by administrator." } }
        ),
        revokeUserSessions(user._id),
      ]);
    }

    res.json({
      success: true,
      message: user.isBanned
        ? `${user.name} has been banned.`
        : `${user.name} has been unbanned.`,
      data: { _id: user._id, isBanned: user.isBanned },
    });
  } catch (err) {
    next(err);
  }
}

export async function adminPromoteToSeller(req, res, next) {
  try {
    const { id } = req.params;
    const user = await User.findById(id);
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found." });
    }
    if (user.role === "admin") {
      return res
        .status(400)
        .json({ success: false, message: "Cannot change an admin's role." });
    }
    if (user.isBanned) {
      return res
        .status(400)
        .json({ success: false, message: "Cannot promote a banned user to Seller." });
    }

    user.role = "seller";
    user.sellerStatus = "approved";
    if (!user.businessName) {
      user.businessName = `${user.name}'s Shop`;
    }
    await user.save();

    // Mark any pending application as approved too
    await SellerApplication.updateMany(
      { userId: user._id, status: "pending" },
      {
        $set: {
          status: "approved",
          reviewedBy: req.user._id,
          reviewedAt: new Date(),
        },
      }
    );

    await createNotification({
      userId: user._id,
      title: "Promoted to Verified Seller!",
      message:
        "An administrator promoted your account to a verified Seller. You can now access the Seller Dashboard and publish listings.",
      type: "seller_approved",
      link: "/dashboard/seller",
    });

    res.json({
      success: true,
      message: `${user.name} has been promoted to an approved Seller.`,
      data: user,
    });
  } catch (err) {
    next(err);
  }
}

// --- Admin Seller Management ---

export async function adminListSellers(req, res, next) {
  try {
    const status = asTrimmedString(req.query.status, 20);
    const search = asTrimmedString(req.query.search, 100);
    const match = { role: "seller" };

    if (["pending", "approved", "rejected"].includes(status)) {
      match.sellerStatus = status;
    }
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      match.$or = [{ name: rx }, { email: rx }, { businessName: rx }];
    }

    const sellers = await User.aggregate([
      { $match: match },
      { $sort: { createdAt: -1 } },
      { $limit: 200 },
      {
        $lookup: {
          from: "listings",
          let: { sid: "$_id" },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ["$sellerId", "$$sid"] },
                isDeleted: { $ne: true },
              },
            },
            { $count: "count" },
          ],
          as: "listingStats",
        },
      },
      {
        $lookup: {
          from: "orders",
          let: { sid: "$_id" },
          pipeline: [
            { $match: { $expr: { $eq: ["$sellerId", "$$sid"] } } },
            {
              $group: {
                _id: null,
                salesCount: { $sum: 1 },
                totalRevenue: {
                  $sum: {
                    $cond: [{ $eq: ["$paymentStatus", "paid"] }, "$amount", 0],
                  },
                },
              },
            },
          ],
          as: "salesStats",
        },
      },
      {
        $lookup: {
          from: "sellerApplications",
          let: { uid: "$_id" },
          pipeline: [
            { $match: { $expr: { $eq: ["$userId", "$$uid"] } } },
            { $sort: { createdAt: -1 } },
            { $limit: 1 },
          ],
          as: "latestApp",
        },
      },
      {
        $project: {
          name: 1,
          email: 1,
          profileImage: {
            $cond: [
              { $gt: [{ $strLenCP: { $ifNull: ["$profileImage", ""] } }, 0] },
              "$profileImage",
              { $ifNull: ["$image", ""] },
            ],
          },
          phone: 1,
          address: 1,
          role: 1,
          sellerStatus: 1,
          businessName: 1,
          businessDescription: 1,
          isBanned: 1,
          createdAt: 1,
          listingCount: {
            $ifNull: [{ $arrayElemAt: ["$listingStats.count", 0] }, 0],
          },
          salesCount: {
            $ifNull: [{ $arrayElemAt: ["$salesStats.salesCount", 0] }, 0],
          },
          totalRevenue: {
            $ifNull: [{ $arrayElemAt: ["$salesStats.totalRevenue", 0] }, 0],
          },
          latestApplication: { $arrayElemAt: ["$latestApp", 0] },
        },
      },
    ]);

    res.json({ success: true, data: sellers });
  } catch (err) {
    next(err);
  }
}

export async function adminGetSellerDetails(req, res, next) {
  try {
    const { id } = req.params;
    const seller = await User.findById(id).lean();
    if (!seller) {
      return res.status(404).json({ success: false, message: "Seller not found." });
    }

    const [listings, sales, applications] = await Promise.all([
      Listing.find({ sellerId: id, isDeleted: { $ne: true } })
        .populate("categoryId", "name")
        .sort({ createdAt: -1 })
        .lean(),
      Order.find({ sellerId: id })
        .populate("buyerId", "name email")
        .populate("listingId", "title price images")
        .sort({ createdAt: -1 })
        .lean(),
      SellerApplication.find({ userId: id }).sort({ createdAt: -1 }).lean(),
    ]);

    res.json({
      success: true,
      data: {
        seller: {
          ...seller,
          profileImage: seller.profileImage || seller.image || "",
        },
        listings,
        sales,
        applications,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function adminUpdateSellerStatus(req, res, next) {
  try {
    const { id } = req.params;
    const { sellerStatus, reason = "" } = req.body;

    if (id === req.user.id) {
      return res.status(403).json({
        success: false,
        message: "You cannot modify your own administrator role or seller status.",
      });
    }

    const seller = await User.findById(id);
    if (!seller) {
      return res.status(404).json({ success: false, message: "Seller not found." });
    }

    if (seller.role === "admin") {
      return res.status(403).json({
        success: false,
        message: "Administrator accounts cannot be modified via seller status.",
      });
    }

    if (sellerStatus === "approved" && seller.isBanned) {
      return res.status(400).json({
        success: false,
        message: "Cannot approve a banned user as a seller.",
      });
    }

    seller.sellerStatus = sellerStatus;
    if (sellerStatus === "approved") {
      seller.role = "seller";
      if (!seller.businessName) {
        seller.businessName = `${seller.name}'s Shop`;
      }
    }
    await seller.save();

    if (sellerStatus === "rejected") {
      await Listing.updateMany(
        { sellerId: seller._id, status: { $in: ["active", "approved"] }, isDeleted: { $ne: true } },
        {
          $set: {
            status: "rejected",
            isFeatured: false,
            rejectionReason: reason || "Seller account suspended by administrator.",
          },
        }
      );
    }

    // Sync pending applications
    if (sellerStatus === "approved" || sellerStatus === "rejected") {
      await SellerApplication.updateMany(
        { userId: seller._id, status: "pending" },
        {
          $set: {
            status: sellerStatus,
            rejectionReason: sellerStatus === "rejected" ? reason : "",
            reviewedBy: req.user._id,
            reviewedAt: new Date(),
          },
        }
      );

      await createNotification({
        userId: seller._id,
        title:
          sellerStatus === "approved"
            ? "Seller Account Approved!"
            : "Seller Application Rejected",
        message:
          sellerStatus === "approved"
            ? "Congratulations! Your seller account is now verified. You can start creating listings."
            : reason ||
              "Your seller application was rejected by an administrator. Please review your details.",
        type: sellerStatus === "approved" ? "seller_approved" : "seller_rejected",
        link:
          sellerStatus === "approved"
            ? "/dashboard/seller"
            : "/dashboard/user/become-seller",
      });
    }

    res.json({
      success: true,
      message: `Seller status updated to ${sellerStatus}.`,
      data: seller,
    });
  } catch (err) {
    next(err);
  }
}
