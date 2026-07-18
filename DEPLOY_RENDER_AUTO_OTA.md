# Deploy backend Xiaozhi tự lấy WebSocket/token qua OTA

## 1. Đưa thư mục này lên GitHub
File `package.json` phải nằm ở thư mục gốc của repository.

## 2. Tạo Render Web Service
- Runtime: Node
- Build Command: `npm install --omit=dev`
- Start Command: `npm start`

## 3. Environment Variables tối thiểu

```env
NODE_ENV=production
APP_ORIGIN=https://TEN-MIEN-FRONTEND-123HOST-CUA-BAN
XIAOZHI_OTA_URL=https://api.tenclass.net/xiaozhi/ota/
XIAOZHI_OTA_METHOD=AUTO
XIAOZHI_DEVICE_ID=02:12:34:56:78:9a
XIAOZHI_CLIENT_ID=550e8400-e29b-41d4-a716-446655440000
MOCK_XIAOZHI=false
```

Không cần đặt `XIAOZHI_WS_URL` và `XIAOZHI_TOKEN`.

## 4. Sau khi deploy
Mở:

`https://TEN-SERVICE.onrender.com/api/health`

Bạn sẽ thấy `otaAutoDiscovery: true` và identity của thiết bị.

## 5. Nếu Xiaozhi yêu cầu kích hoạt
Khi frontend mở WebSocket, backend sẽ gửi sự kiện `activation` chứa mã kích hoạt nếu OTA trả mã. Mã cũng xuất hiện trong thông báo lỗi/status của giao diện. Hãy dùng mã đó để liên kết thiết bị trong nền tảng Xiaozhi của bạn, rồi tải lại trang để backend gọi OTA lại.

## Lưu ý
Giữ nguyên `XIAOZHI_DEVICE_ID` và `XIAOZHI_CLIENT_ID`. Nếu thay hai giá trị này, Xiaozhi sẽ coi đó là một thiết bị khác và có thể yêu cầu kích hoạt lại.
