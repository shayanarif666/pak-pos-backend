/** "Pepsi - 1.5L" for a variant, "Pepsi" for a product. */
export const PRODUCT_VARIANT_LABEL = ({ title, variant_name }) =>
  variant_name && !String(title || "").includes(variant_name) ? `${title} - ${variant_name}` : title
