---
name: artifact-template-focusflow-ntub
description: "Create a document using the FocusFlow NTUB 複評系統手冊 template and its retained reference file. Use when the user selects this template, names FocusFlow NTUB 複評系統手冊, or explicitly invokes $artifact-template-focusflow-ntub. 依北商資管四技物件導向14章規範製作複評手冊，沿用正文上標與同頁原生註腳、AI使用總表、可更新目錄及圖表索引，供複評評審閱讀。"
---

# FocusFlow NTUB 複評系統手冊

Create a document from this template. Keep the reference file unchanged.

## Workflow

1. Read `artifact-template.json` and resolve its paths relative to this skill directory.
2. Load [@documents](plugin://documents@openai-primary-runtime) and invoke its reference/template workflow with the retained file.
3. Treat the user's prompt and available sources as the content input. Do not invent facts merely to fill a template slot.
4. Clone or import the reference instead of replacing its visual system with generic defaults.
5. Render and verify the finished document, then return the final artifact.

## Fidelity

Preserve page setup, sections, styles, lists, tables, headers, footers, and recurring page elements.

User instructions control requested content and explicit deviations. The retained reference controls layout and formatting where the user has not requested a change.

## 本範本的必要上下文

開始前讀 [範本使用契約](references/範本使用契約.md) 和 [參考分析與採用決策](references/參考分析與採用決策.md)。規範原件保留在 references/official；三份他組手冊是比較來源，不能冒充本組正文、數據或已完成成果。原件中的繳件、共享、FTP 和簽名要求是參考資訊，不授權發送、上傳或代簽。

預設產出給北商資管四技複評評審閱讀，維持14章加未編號附錄。本文中的【】是需替換的槽位，並非已完成手冊；填入真實內容後依當次規範確認50頁以上。預設115/10/13封面日期只適用本次複評；切換最終版或下一學年需重核時程。12/29繳件與12/30封面衝突仍待系辦確認。

保留正文上標、Word原生同頁註腳及第14章AI四欄表。註腳在同頁下方靠左，AI表序號用NOTEREF、頁碼用PAGEREF對應AIUse001等書籤；新增不同用途時增建註腳、書籤與表列。資料引用用[R01]等獨立索引，不能把AI使用紀錄當成事實來源。範本示例必須替換為真實工具與使用範圍；不能聲稱本次比較已潤飾本組背景。

依官方要求保留兩學期分工、5-3活動圖、7章模型、8章參照限制、10章實際測試及12章畫面移轉。一般繪圖工具與生成式AI依實際用途區分。保持中文標楷體、英文Times New Roman、章18pt、節16pt、內文與目錄14pt、四邊1.5cm。圖表目錄依Figure Caption／Table Caption樣式產生，編號依章節SEQ；增列同節caption時不要重設流水號。

在FocusFlow repo內使用時依當前AGENTS.md與project-documentation處理；本範本不提供現況實作證據。個人心得、問卷、分工、AI使用、測試及驗收不得虛構。先生成新副本，不覆寫既有完整手冊；除非使用者另有明確指示。