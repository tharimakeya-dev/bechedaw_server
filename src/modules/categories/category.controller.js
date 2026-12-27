import mongoose from "mongoose";
import { z } from "zod";
import { Category } from "./category.model.js";
import { Listing } from "../listings/listing.model.js";
import { escapeRegex } from "../../utils/security.js";

export const categorySchema = z.object({
  name: z.string().trim().min(2, "Category name is required").max(80),
  description: z.string().trim().max(500).optional().default(""),
  image: z.string().trim().max(1000).optional().default(""),
  isActive: z.boolean().optional().default(true),
});

export const updateCategorySchema = categorySchema.partial();

export async function listCategories(req, res, next) {
  try {
    const isAdmin = req.user?.role === "admin";
    const includeInactive = isAdmin && req.query.includeInactive === "true";
    const match = includeInactive ? {} : { isActive: true };

    // Use grouped sub-pipeline so full listing documents are never embedded (avoids 16MB BSON crash)
    const categories = await Category.aggregate([
      { $match: match },
      {
        $lookup: {
          from: "listings",
          let: { cid: "$_id" },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ["$categoryId", "$$cid"] },
                isDeleted: { $ne: true },
              },
            },
            {
              $group: {
                _id: null,
                activeCount: {
                  $sum: {
                    $cond: [{ $in: ["$status", ["active", "approved"]] }, 1, 0],
                  },
                },
                totalCount: { $sum: 1 },
              },
            },
          ],
          as: "counts",
        },
      },
      {
        $project: {
          name: 1,
          description: 1,
          image: 1,
          isActive: 1,
          createdAt: 1,
          listingCount: {
            $ifNull: [{ $arrayElemAt: ["$counts.activeCount", 0] }, 0],
          },
          ...(isAdmin
            ? {
                totalListingCount: {
                  $ifNull: [{ $arrayElemAt: ["$counts.totalCount", 0] }, 0],
                },
              }
            : {}),
        },
      },
      { $sort: { listingCount: -1, name: 1 } },
    ]);

    res.json({ success: true, data: categories });
  } catch (err) {
    next(err);
  }
}

export async function getCategoryById(req, res, next) {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid category ID." });
    }

    const isAdmin = req.user?.role === "admin";
    const category = await Category.findById(id).lean();
    if (!category || (!category.isActive && !isAdmin)) {
      return res.status(404).json({ success: false, message: "Category not found." });
    }

    const listingCount = await Listing.countDocuments({
      categoryId: id,
      status: { $in: ["active", "approved"] },
      isDeleted: { $ne: true },
    });

    res.json({ success: true, data: { ...category, listingCount } });
  } catch (err) {
    next(err);
  }
}

export async function createCategory(req, res, next) {
  try {
    const existing = await Category.findOne({
      name: new RegExp(`^${escapeRegex(req.body.name)}$`, "i"),
    });
    if (existing) {
      return res
        .status(409)
        .json({ success: false, message: "A category with this name already exists." });
    }

    const category = await Category.create(req.body);
    res.status(201).json({
      success: true,
      message: "Category created successfully.",
      data: category,
    });
  } catch (err) {
    next(err);
  }
}

export async function updateCategory(req, res, next) {
  try {
    const { id } = req.params;
    if (req.body.name) {
      const duplicate = await Category.findOne({
        _id: { $ne: id },
        name: new RegExp(`^${escapeRegex(req.body.name)}$`, "i"),
      }).lean();
      if (duplicate) {
        return res
          .status(409)
          .json({ success: false, message: "A category with this name already exists." });
      }
    }

    const category = await Category.findByIdAndUpdate(
      id,
      { $set: req.body },
      { new: true, runValidators: true }
    );
    if (!category) {
      return res.status(404).json({ success: false, message: "Category not found." });
    }
    res.json({
      success: true,
      message: "Category updated successfully.",
      data: category,
    });
  } catch (err) {
    next(err);
  }
}

export async function deleteCategory(req, res, next) {
  try {
    const { id } = req.params;
    const attachedCount = await Listing.countDocuments({
      categoryId: id,
    });

    if (attachedCount > 0) {
      return res.status(400).json({
        success: false,
        message: `Cannot delete this category because ${attachedCount} listing(s) reference it. Deactivate it instead.`,
      });
    }

    const deleted = await Category.findByIdAndDelete(id);
    if (!deleted) {
      return res.status(404).json({ success: false, message: "Category not found." });
    }

    res.json({
      success: true,
      message: "Category deleted successfully.",
    });
  } catch (err) {
    next(err);
  }
}
