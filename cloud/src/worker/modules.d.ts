// A .bin file is bundled into the Worker as a Data module (wrangler's default rule).
declare module "*.bin" {
  const data: ArrayBuffer;
  export default data;
}
