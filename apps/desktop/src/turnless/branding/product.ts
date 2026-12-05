import brand from "../../../../../turnless/modules/branding/brand.json" with { type: "json" };

export const DESKTOP_PRODUCT_NAME = process.env.TURNLESS_EXPERIMENT_ROOT ? brand.name : "T3 Code";
