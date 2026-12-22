# mobile-qa
Repo công khai Kasher07/mobile-qa chạy GitHub Actions kiểm tra web/app di động (Node 22+, `npm ci`). Chi tiết: README.md.
Check (cổng duy nhất): `npm run check` = node --check + `checks/core.test.mjs` + bash -n runner/*.sh.
Phát hành: `npm run ship` = check, smoke `checks/smoke.mjs`, rồi push đúng SHA đã kiểm; smoke đỏ thì không push. Không có deploy.
`checks/` được bảo vệ: không sửa test/smoke cho qua; sửa là commit riêng có lý do.
Mã thoát: 0 đạt, 1 lỗi phát hiện, 2 đầu vào sai/thiếu kết luận; app-qa 75 = runner không sẵn sàng (không tính đạt).
Giữ LF cho file .sh (.gitattributes). Chỉ đưa URL/dữ liệu công khai vào luồng công khai; không ghi token/cookie.
Xin phép chủ trước khi ghi/xóa dữ liệu thật, gửi tin, tốn tiền, đổi DNS. Không tự bật `--allow-writes`.
Cloud sessions: run `npm ci`, then `npm run check`. Real-phone runs (`bin/mobile-qa.mjs`, `bin/app-qa.mjs`) are started from a local session only.
Đổi runner: chạy thử một lần `kit-heavy run -- node bin/mobile-qa.mjs <url công khai>`.
