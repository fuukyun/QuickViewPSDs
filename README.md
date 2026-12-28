# QuickViewPSDs

Xem nhanh nhiều file PSD/PSB trên trình duyệt. Không cần cài đặt, không cần server, ảnh không rời khỏi máy.

## Dùng

Mở `index.html` bằng Chrome, Edge, Firefox hoặc Safari 16.4 trở lên, rồi kéo file hay thư mục vào trang. Có thể đưa nguyên thư mục này lên GitHub Pages.

Mỗi file tối đa 100 MB (hằng số `MAX_BYTES` trong `app.js`).

| Phím (khi xem lớn) | Tác dụng |
| --- | --- |
| ← → | Ảnh trước, ảnh sau |
| + − hoặc lăn chuột | Phóng, thu |
| 0 / 1 | Vừa khung / 100% |
| Shift + mũi tên, hoặc kéo chuột | Di chuyển ảnh |
| Esc | Đóng |

## Giới hạn

- Hiển thị ảnh tổng hợp mà Photoshop lưu trong file, không dựng lại từng layer. File lưu khi tắt **Maximize Compatibility** chỉ hiện được ảnh thu nhỏ, hoặc báo lỗi nếu không có.
- Chưa áp dụng ICC profile: màu của file CMYK, Adobe RGB, Display P3 chỉ gần đúng.
- Ảnh trên 64 triệu pixel (16 triệu trên thiết bị cảm ứng) được giảm độ phân giải khi xem lớn và khi lưu PNG.
