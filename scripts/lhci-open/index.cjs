// LHCI calls require("open") as a function. Modern open is ESM-only.
module.exports = async (...args) => {
  const { default: open } = await import("open-modern");
  return open(...args);
};
