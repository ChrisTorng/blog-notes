# blog-notes

[ChrisTorng 學習天地的隨筆](https://christorng.idv.tw/notes/)：Markdown 隨筆、草稿、分類、RSS、編輯與發布。Cloudflare Worker 提供 API，D1 儲存資料；公開頁面及編輯器由 [主站](https://github.com/ChrisTorng/christorng.github.io) 維護。

## 使用

- [隨筆](https://christorng.idv.tw/notes/) · [RSS](https://christorng.idv.tw/notes/feed.xml)
- [編輯器](https://christorng.idv.tw/notes/editor/) 需 Cloudflare Access 登入。
- 公開新隨筆會觸發 Kit 郵件發布流程；修改不重寄、不改首次發布時間。
- 支援 Markdown 預覽、書籤參照、草稿及 Markdown ZIP 匯出。

## 開發

```powershell
npm ci
./scripts/setup-local.ps1
npm run db:migrate
npm run dev
npm run check
```

本機 Worker 使用 8787；登入使用 `.dev.vars` 的 `LOCAL_ADMIN_TOKEN`，本機資料位於 `.wrangler/state/`。正式部署由 Worker CI 處理；正式 D1 migration 另行確認、不得重跑既有 migration。完整站點開發請參考主站及作者 repo 說明。

## 授權

The original software and documentation authored for this repository are licensed under the [MIT License](LICENSE). Third-party code, dependencies, models, datasets, taxonomic data, images, media, tutorial materials, and other content retain their own licenses and are not relicensed by this notice. User content, private records, credentials and personal data are not included in this license grant.
