/** @deprecated Local machine upload was removed. Use compileSketch + uploadManager. */
export async function uploadViaServer() {
  throw new Error("Nạp qua cầu nối cục bộ đã được loại bỏ. Hãy dùng luồng Nạp chương trình qua Web Serial và bootloader gốc.");
}
