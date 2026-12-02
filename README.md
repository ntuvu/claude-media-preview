# media-preview

Mod cho Claude Code CLI: hiển thị **ảnh, video và audio ngay trong transcript** thay vì chỉ một file path.

- **Ảnh** (png, jpg, webp, heic, svg, gif, …): vẽ inline bằng giao thức đồ hoạ của terminal (Ghostty, kitty, iTerm2, WezTerm). Định dạng không phải PNG được convert bằng `sips` / `qlmanage` / `ffmpeg` và cache lại.
- **Video / GIF** (mp4, mov, mkv, webm, …): hiện thumbnail + nút **▶ Phát** để phát ngay trong terminal (ffmpeg tách frame 12 fps, tiếng qua `afplay`), tối đa 5 phút.
- **Audio** (mp3, wav, m4a, flac, ogg, …): hiện waveform + thời lượng, nút **▶ Phát** / **■ Dừng**.
- Video và audio có **thanh tiến độ** chạy theo thời gian phát (`━━━━●────  0:12 / 3:04`).

- **Ảnh paste / kéo thả vào ô chat**: thay vì chỉ thấy `[Image #N]`, thumbnail hiện ngay ở dải phía trên ô chat khi còn đang soạn, và dưới tin nhắn sau khi gửi.

Preview xuất hiện dưới: câu trả lời của Claude có nhắc tới file, prompt của bạn có path (gõ hoặc kéo thả), và tool call đọc/ghi/tạo file media (Read, Write, Bash…).

## Cài đặt

Tại prompt của Claude Code trong terminal:

```
/plugin install media-preview --marketplace ntuvu/claude-media-preview
```

Trả lời `y` để thêm marketplace, rồi chọn scope (user scope để dùng ở mọi session).

Từ shell:

```
claude plugin install media-preview --marketplace ntuvu/claude-media-preview
```

Trong app desktop (nơi `/plugin` không chạy): bấm + cạnh ô prompt → Plugins → Add marketplace với `ntuvu/claude-media-preview` → Add plugin.

## Dừng phát

Bấm lại nút **■ Dừng** dưới preview đang phát.

## Yêu cầu

macOS (`sips`, `qlmanage`, `afplay`), `ffmpeg` + `ffprobe` (`brew install ffmpeg`), và một terminal hỗ trợ ảnh. Trong tmux ảnh không hiện được.

## License

MIT
