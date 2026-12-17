# Pine Copper

Giao diện web để duyệt danh sách phim, tìm kiếm và xem phim từ Pine.

## Chạy và build

Cần Node.js `>=22.12.0`.

```sh
npm ci
npm run dev:ui
npm run build
```

Khi phát hành, đặt `VITE_API_BASE_URL` thành origin HTTPS của dịch vụ API Pine trước khi build. Nếu để trống, giao diện gọi `/api/` trên cùng origin. Frontend không chứa thông tin phiên guest; mọi request Pine và phát video cần backend tương thích.

```sh
VITE_API_BASE_URL=https://api.example.com npm run build
```

## Tính năng

- Danh sách phim với nút tải thêm
- Tìm kiếm phim
- Chọn tập và phát video được backend cấp quyền

Repo này chỉ phát hành frontend. Backend, cấu hình guest và dữ liệu phiên không nằm trong repo hay Release.

## Tự phục hồi kết nối GitHub Pages trên máy Mac này

Checkout cục bộ cần có backend riêng tại `server/index.mjs`, cấu hình guest,
Node tại `/usr/local/bin/node`, `cloudflared` và `gh` tại `/opt/homebrew/bin`.
Đăng nhập `gh` bằng tài khoản có quyền sửa repository variable và chạy workflow
của `syhm-zentrixa/pine-copper`. Script dùng phiên đăng nhập hiện có, không lưu token mới.

```sh
npm run service:install
npm run service:status
npm run service:check
```

Installer tạo ba LaunchAgent cho API, tunnel và watchdog. Chúng chạy độc lập với
Codex và tự chạy khi đăng nhập macOS. Watchdog kiểm tra `/api/dramas` mỗi phút;
sau ba lần tunnel lỗi liên tiếp trong khi backend vẫn trả danh sách phim và
Internet còn hoạt động, nó khởi động lại tunnel. Nếu backend không phản hồi cả
health check, nó cũng được khởi động lại sau ba lần lỗi. Khoảng nghỉ tối thiểu
giữa hai lần khởi động lại cùng dịch vụ là năm phút.

Chỉ URL mới đã tải được dữ liệu và có CORS hợp lệ mới được đưa vào
`VITE_API_BASE_URL`. Watchdog truyền URL đó vào workflow, chờ triển khai và xác
minh file JavaScript công khai đã chứa URL mới. Tên workflow gắn với URL giúp
tránh tạo trùng khi tiến trình bị ngắt. Lỗi GitHub được thử lại sau năm phút;
lỗi nguồn Pine hoặc mất mạng không làm tunnel khởi động lại liên tục.

Trạng thái nằm tại `.data/pages-watchdog-state.json`; log nằm tại
`.data/logs/pages-watchdog.log` và `.data/logs/pages-watchdog-error.log`.
Dùng `npm run service:uninstall` để dừng và gỡ cả ba dịch vụ.

Máy vẫn cần thức, có mạng và người dùng đã đăng nhập. Không thể phục vụ web
trong lúc máy tắt/ngủ. Sau khi mạng trở lại, giám sát tiếp tục ở lượt kiểm tra
kế tiếp; việc phục hồi tunnel và triển khai Pages có thể mất vài phút.
