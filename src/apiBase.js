/** Build API: Netlify function in production, Vite middleware in local development. */
const ENV = import.meta.env || {};

export function resolveBuildApiUrl() {
  // Production must pass through the Netlify Function so its service token remains server-side.
  if (ENV.DEV) return "/api/compile";
  return "/.netlify/functions/compile";
}

export const BUILD_API_MISSING_MESSAGE =
  "Chưa cấu hình GitHub Actions cho dịch vụ biên dịch CT ROBOT EDU. Quản trị viên cần đặt GH_ACTIONS_TOKEN, GH_OWNER và GH_REPO trong Netlify; người dùng không cần cài ứng dụng cầu nối trên máy tính.";
