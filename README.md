# Kickコメントスクロール（API版・試作）

Kick のライブチャットとアーカイブのチャットリプレイをニコニコ風に動画上へ流す Tampermonkey スクリプトです。

コメントの取得にチャット欄の DOM を使わず、Kick のチャンネル情報 API と
Pusher の WebSocket から新着コメントを直接受け取ります。
そのため、チャット欄を閉じていても、小さいウィンドウでもコメントが流れます。

## インストール

Tampermonkey を入れたブラウザで、以下のリンクを開いてください。

https://raw.githubusercontent.com/masamasa1029/KickCommentScrollApi/main/KickCommentScrollApi.user.js

## 使い方

- Kick の配信ページを開くと、コメントが動画の上を流れます
- 設定は Tampermonkey メニューの「コメントスクロール設定を開く」か、
  Alt+Shift+K で開けます
- フォントサイズ・透過度・流れる速さ・レーン数・配置モードなどを変えられます

## 注意

- Kick の非公式 API を使っているため、Kick 側の仕様変更で動かなくなることがあります
- 試作版です

## ライセンス

MIT
