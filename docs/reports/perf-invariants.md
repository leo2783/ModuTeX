# 文件編輯與編譯的不變量與反例

## 工作區檔案與 PDF 分塊讀取

每次成功附加一個區塊後，緩衝區等於作業系統自同一個檔案控制代碼依序回傳的位元組串接。空緩衝區滿足初始條件；每次只附加本次實際讀到的位元組，並先檢查加法與讀取上限，故歸納後位元組順序與長度均成立。PDF 路徑還會在第一次讀取時核對五個標頭位元組。返回前再核對檔案身分及長度，並從同一份內容與檔案身分計算版本。因此對兩種讀取上限內、讀取期間未變更的有效 PDF，一般與 PDF 讀取結果的位元組及版本相同。[實作](../../apps/desktop-tauri/src/platform/windows_files.rs) · [64 KiB 邊界屬性測試](../../apps/desktop-tauri/tests/unit/windows_files.rs)

## 編譯輸入快照的內容與生命週期

設磁碟快照為從相對路徑到位元組序列的映射 $D$，已驗證的編輯器覆蓋資料為 $O$。成功完成暫存後，每個檔案 $p$ 的輸入等於 $O(p)$（若存在），否則等於 $D(p)$。建構器先為每個磁碟檔案建立指向原始位元組的切片。對每一筆覆蓋資料，既有檔案只替換該路徑的切片，新檔案則在驗證父目錄後加入。由覆蓋路徑唯一性，逐筆處理保持其餘路徑的映射；最後排序只改變列舉順序。Rust 的借用生命週期使兩個來源在暫存與寫入過程中均保持有效。編譯前後的磁碟快照比對仍使用原始磁碟資料。[建構與寫入](../../apps/desktop-tauri/src/services/compile_service/staging.rs) · [快照驗證與編譯入口](../../apps/desktop-tauri/src/services/compile_service.rs)

## Draft 覆蓋資料與磁碟基準

Draft 段落預覽可以與基準快照共用依賴檔的位元組。初始時，每個檔案對應同一份內容；套用段落修改只替換工作快照中入口檔的指標，基準快照的入口檔指標仍指向原始內容。對完整文件編譯中的段落回退路徑，服務先保存舊指標與檔案索引，編譯器只能借用快照，無法重排檔案。編譯返回即依該索引恢復原始指標，故後續驗證使用磁碟基準，成功與失敗返回均成立。[Draft 服務](../../apps/desktop-tauri/src/services/draft_service.rs)

## 桌面編譯日誌的長度上限

令 $n$ 為輸入日誌的 Unicode 純量數、$M$ 為設定上限、$L$ 為截斷提示的純量數。若 $n\le M$，完整日誌與原文逐位元組相同。若 $n>M$，函式會保留提示與最後 $\max(0,M-L)$ 個純量，因此輸出長度為 $\max(L,M)$。由尾端的純量邊界取後綴可保證 UTF-8 完整。這項保證只到純量邊界，組合字元仍可能與前一個字母分離。

「對任何上限，輸出長度都不會超過上限」有反例。輸入為 `a` 且上限為零時，函式仍輸出完整提示。產品呼叫端使用 262,144 的固定上限，大於提示長度，因此實際編譯日誌滿足長度限制。[實作](../../apps/desktop-tauri/src/services/compile_service/diagnostics.rs) · [上限定義](../../apps/desktop-tauri/src/schemas/protocol.rs) · [屬性測試](../../apps/desktop-tauri/tests/unit/compile_service.rs)

## UTF-16 位置與 UTF-8 位元組

令字串的 Unicode 純量依序為 $c_1,\ldots,c_n$，其前 $k$ 個純量在 UTF-16 和 UTF-8 的長度分別為 $U_k$ 與 $B_k$。每個有效純量邊界的映射為 $U_k\mapsto B_k$。初值 $U_0=B_0=0$。加入一個純量時，兩者分別增加該純量的 UTF-16 單位數與 UTF-8 位元組數。若增加兩個 UTF-16 單位，兩者中間的位置會切開代理對，索引以無效值標記。歸納可知所有純量邊界都可映射，代理對內部都會被拒絕。對純 ASCII，每次增加量皆為一，故所有位置均滿足 $U_k=B_k=k$，空字串也成立。[實作](../../crates/document-core/src/utf8.rs) · [公開讀取介面的屬性測試](../../crates/document-core/tests/source.rs)

## 換行統計與開檔成本

有效 UTF-8 的多位元組序列中，每個位元組都大於 127，故 CR 與 LF 的 ASCII 位元組只會出現在各自的控制字元。令 $C,L,P$ 分別為 CR、LF 及相鄰 CRLF 的出現次數。兩個 CRLF 無法共享同一個位元組，因此獨立 CR 與 LF 的數量恰為 $C-P$ 與 $L-P$。此式對空字串、結尾 CR 及混合換行均成立。[換行統計](../../crates/document-core/src/utf8.rs) · [屬性測試](../../crates/document-core/tests/source.rs)

原生 Rust release 以相同輸入呼叫公開的 `SourceDocument::open`，每輪 31 次取中位數，依 dev、perf、perf、dev 排序執行。下表列各版本的兩輪中位數。每次計時後另以 `to_bytes` 核對完整內容。輸入由表中片段重複至不超過 1 MiB。磁碟讀取、WASM 與繪製時間仍須在各自的產品流程量測。

| 重複片段（LF 結尾） | 位元組 | dev `5e620a9`（毫秒） | perf（毫秒） |
| --- | ---: | ---: | ---: |
| `hello world` | 1,048,572 | 3.504、3.658 | 0.291、0.292 |
| `繁體中文𠀀 hello` | 1,048,570 | 2.960、2.895 | 2.259、2.216 |

## 編輯後的來源位置

令 $D_i$ 為前 $i$ 筆修補的 UTF-16 插入長度減刪除長度總和，$D_0=0$。每個修補起點嚴格遞增，區間不重疊。對合法位置 $p$，二分搜尋求得起點不大於 $p$ 的修補數 $i$。若 $i=0$，位置不變。若 $p$ 等於第 $i$ 筆起點或仍在該修補內，起點加 $D_{i-1}$ 即為左偏結果，右偏再加該筆插入長度。其他情況下前 $i$ 筆全在 $p$ 之前，結果為 $p+D_i$。此分支順序與 [Rust 映射](../../crates/document-core/src/changes.rs) 相同。反例是相鄰修補共用端點，將端點歸給前一筆會漏掉下一筆的右偏移量。

[視覺編輯器](../../apps/frontend/src/features/visual-editor/schema.ts) 依序處理由右至左、嚴格分離且各自限於單一文字區塊的步驟時，先前步驟不會改變後續步驟的舊座標。每個區塊修改範圍外的前綴與後綴均不變，故範圍右端只需加該區塊的長度差。若步驟接觸、順序不同或跨區塊，改用一般映射。[正序與逆序屬性測試](../../apps/frontend/tests/editor/history-properties.test.ts) 比對實際來源、完整重解析及儲存格邊界。

同一台機器的 Chrome 對每份文件輸入 20 次交錯的 ASCII 與「雪」，並核對內容與版本。開啟上述位置換算前後，100、500、2,000 個儲存格的同步輸入 p95 分別從 5.8、14.8、62.0 ms 降至 4.6、7.5、44.2 ms。兩次量測均使用此分支已修改的文件核心。計時範圍從派送編輯交易到同步更新返回，尚未涵蓋輸入法、桌面宿主與螢幕繪製。[瀏覽器基準](../../apps/frontend/tests/performance/visual-runtime.ts)

## 大量修補的片段合併

合併前有 $n>256$ 個非空片段。舊迴圈每輪將 128 個片段併成一個，因此第一個不超過上限的數目是 $k=n-127\lceil(n-256)/127\rceil$，且 $130\le k\le256$。新版從 $n-1$ 個分界選出 $k-1$ 個，排序後補上終點 $n$。相鄰分界形成非空、互斥且覆蓋所有片段的分組。依序串接每組不改變任何位元組，原快照由不可變共享片段保留。分界以相鄰片段中較大的位元組長度優先，實際合併位置可與舊版不同。選擇與串接所需時間為 $O(n+k\log k+B)$，其中 $B$ 是被合併的文字位元組數。[實作](../../crates/document-core/src/source.rs) · [BOM、代理對、CRLF 與還原測試](../../crates/document-core/tests/source.rs)

## 批次編輯量測（2026-12-12）

同機 Windows、Node 24.22.1、Rust release，舊版取自 `36bf893`。下表為中位數，單位毫秒。量測後核對內容、快照與片段數，視覺編輯逐塊比對完整重解析。

| 路徑 | 輸入 | 舊版 | 新版 | 倍率 |
| --- | ---: | ---: | ---: | ---: |
| Rust apply | 128 筆 | 0.0194 | 0.0205 | 0.95 |
| Rust apply | 10,000 筆 | 10.095 | 1.035 | 9.75 |
| Rust apply | 100,000 筆 | 1884.04 | 12.44 | 151.4 |
| 前端 SourceDocument.apply，含 JSON 與 WASM | 100,000 筆 | 678.20 | 104.23 | 6.51 |
| 同步視覺編輯 | 1 區塊 | 0.295 | 0.184 | 1.61 |
| 同步視覺編輯 | 100 區塊 | 20.88 | 1.97 | 10.59 |
| 同步視覺編輯 | 600 區塊 | 635.77 | 7.95 | 79.98 |
| 同步視覺編輯 | 1,200 區塊 | 2668.12 | 16.84 | 158.40 |
| 同步視覺編輯 | 2,000 區塊 | 7551.41 | 27.28 | 276.83 |

- 交易以 n 個 a 為輸入，在每個原座標插入「中」，expected 為空字串。小於 50,000 筆重複 11 次，其他 5 次。Rust 另一次 10 萬筆量測為 1914.21 → 15.12 毫秒。微秒級小交易受計時精度與排程影響，未證實加速。
- 視覺文件為 article，內文重複 `\par`、換行、`Cell body`、換行。預先建立 ProseMirror 交易，由後往前在每個區塊開頭插入「雪」。計時涵蓋 `prepareVisualEdit`、`source.apply`、`advanceVisual`。最多 100 區塊取 7 次，其餘取 3 次。不含建立交易、首次解析、DOM、繪製或桌面宿主。

## SyncTeX 頁面索引

對任何成功建構的索引，每個頁面所保存的索引值 $i$ 皆指向該頁具有來源路徑且行號非零的記錄。空索引使此命題平凡成立。每次建構迭代先保存目前的記錄數 $i$，再將記錄附加到位置 $i$。只有來源路徑存在且行號非零才把 $i$ 加入該記錄的頁面清單。往後的迭代只會附加記錄，已保存的位置與來源對應保持有效。欄位為私有，查詢以共享參照讀取已建構的索引。[建構與查詢](../../crates/document-core/src/synctex.rs)

## SyncTeX 有向寬度與反向搜尋

「所有排版記錄的寬度都非負」有實際反例。修復提交 `a5dddcf` 收錄的 XeTeX 中文標點記錄具有寬度 $-422052$。設水平起點為 $x$、有向寬度為 $w$，則水平覆蓋區間為 $[\min(x,x+w),\max(x,x+w)]$。對任一查詢點，在兩個軸上分別夾至閉區間，可分別最小化兩個平方距離項，因此所得點也是矩形內歐氏距離最近的點。解析時已驗證端點，查詢也會拒絕非有限數與絕對值大於 $10^{12}$ 的座標。兩個座標差的絕對值至多為 $2\times10^{12}$，故距離為有限數。此推導涵蓋負寬、零寬及退化為單點的記錄。[實作](../../crates/document-core/src/synctex.rs) · [含競爭記錄的屬性測試](../../crates/document-core/tests/synctex.rs)

## Windows 檔案讀取的大小上界

每輪開始時，累積長度至多為讀取上限。初值為零，且只有在新長度通過上限檢查後才會附加資料，因此可由歸納法得證。上限至多 64 MiB，單次 ReadFile 的緩衝區為 64 KiB，故相加至多為 67,174,400，在支援的 32 位元與 64 位元 Windows 都能以 usize 表示。初次查詢的大小已通過同一上限，轉為 usize 亦可精確表示。讀取完成時仍需比對實際長度與最終檔案大小。[實作](../../apps/desktop-tauri/src/platform/windows_files.rs)

## 分塊串流雜湊與全檔讀取的等價性

令檔案內容位元組序列為 $B=b_1\|\cdots\|b_k$，各區塊滿足 $|b_i|\le 65536$。固定前綴後，第 i 次 update 完成時，已處理的完整區塊及尚未滿一區塊的尾端等於前 i 段串接的結果。初始值只含前綴，每次附加新位元組後仍滿足此條件。只在結尾填補一次，故摘要等於整份串接後的一次性雜湊。函式 `hash_from_handle` 僅配置單一 64 KiB 堆疊緩衝區（$O(1)$ 記憶體），先對 `file_id` 與長度前綴做域分離，再串流吸收各區塊，完成後二次核對 `after_id == identity && after_size == total && total == size`。身分與長度檢查無法辨識同長度覆寫。此等價性以讀取期間內容穩定為前提。緩衝讀取若觀察到初始長度不同，會依實際位元組重算前綴。屬性測試獨立串接版本前綴和原始資料，驗證兩條路徑與單次 SHA-256 一致。存檔衝突檢查（`write_file_internal`、`delete_file_if_revision_internal`）與編譯後磁碟快照核對（`validate_compile_snapshot_excluding`）全面改用此串流雜湊，將尖峰記憶體從 $O(|B|)$（最高 64 MiB）降至常數 64 KiB。[串流實作](../../apps/desktop-tauri/src/platform/windows_files.rs) · [快照 $O(1)$ 雜湊對照](../../apps/desktop-tauri/src/services/filesystem.rs) · [邊界屬性測試](../../apps/desktop-tauri/tests/unit/windows_files.rs)

## 內容定址編譯產物快取與失效邊界

快取鍵包含擁有者、工作區、引擎、入口、本地日期、執行檔路徑與長度及修改時間、設定檔參數、環境、搜尋路徑、目錄清單和有效檔案。變長欄位有長度前綴，分支有標記，檔案依相對路徑排序。磁碟檔案使用讀取時對身分、長度和內容計算的版本摘要，覆蓋檔案則直接雜湊內容。兩者標記不同，故即使覆蓋文字恰為磁碟版本字串，也不能混用。假設未發生 SHA-256 碰撞，任一已編碼欄位變更即失效。命中後仍驗證磁碟快照，並依設定寫出產物。

**隔離反例**　同一視窗的兩個工作區，所有檔案均由相同內容覆蓋時，擁有者、檔名和內容完全相同。舊鍵會讓第二個工作區命中第一個工作區的結果。新版在雜湊前加入工作區 ID。[回歸測試](../../apps/desktop-tauri/tests/unit/compile_service.rs) 交替切換兩個工作區、修改單一覆蓋檔案再還原，逐次檢查引擎執行次數、回傳身分與快取命中狀態。

**撤銷順序**　先驅逐再取消時，背景工作可在兩者之間重新寫入。新版先取消，再取得快取鎖驅逐。背景工作必須在同一把鎖內檢查取消狀態。若先寫入，後續驅逐會刪除該項。若驅逐先完成，後續寫入會看見取消而跳過。此論證涵蓋已登記的執行工作，適用於關閉工作區、撤銷擁有者及服務結束。[生命週期](../../apps/desktop-tauri/src/services/compile_service.rs)

**容量**　單項超過 64 MiB 直接略過。其餘先移除同鍵舊項，再從最久未使用端驅逐，直到項目數小於 8 且剩餘容量足夠。插入後兩項上限同時成立。計費涵蓋 PDF、日誌、SyncTeX、診斷陣列和訊息容量及路徑長度，未含配置器、索引和呼叫端副本。

**有效範圍**　沒有副檔名的輸入也可能含有 \time，文件類別也可預設使用當日日期。新版檢查所有檔案，對已知時鐘、亂數、動態控制序列、Lua 和不明寫入目標停用快取，並固定加入本地日期。自訂設定檔和預設模擬器仍不快取。這些條件不能證明任意 TeX 程式的決定性。例如外部套件被替換而搜尋路徑不變，或編譯器被同長度覆寫並還原修改時間，仍可能重用舊產物。[快取實作與測試](../../apps/desktop-tauri/src/services/compile_service/cache.rs)

**階段量測**　Windows 除錯建置，以模擬引擎的依賴失效測試加入 8 MiB 固定內容素材，預熱後重複六次。相較 5d51f50，重用磁碟摘要後，合併輸入與雜湊中位數從 183.78 降至 43.90 毫秒，重測為 40.55 毫秒。整次快取命中從 574.69 降至 487.33 毫秒，重測為 431.39 毫秒。首輪有一次 3958.98 毫秒的離群值，已納入統計。此量測在後續鎖與驅逐重構前執行，未測量真實引擎的冷啟動或 PDF 顯示。

## 延遲尾移視覺投影與視窗化 DOM 裝飾

設單一儲存格索引 $i$ 發生來源長度變化 $\Delta$，且對所有 $j>i$ 的儲存格其來源座標皆嚴格大於編輯尾端（即 `monotonicAfter` 成立）。以弱表保存 `TailShift { afterIndex: i, delta: \Delta }` 後，對任意索引 $k$，其偏移總和為 $\delta(k)=\sum_{\text{afterIndex}<k}\text{delta}$。對 $k\le i$，偏移為 $0$，屬性與區段完全不變；對 $k>i$，每個起迄點恰好平移 $\Delta$，與完整重新解析 `projectVisual` 之結果逐欄位相等（歸納於編輯步數 $t$）。透過 `projectedBlockAt` / `projectedSegmentsAt` / `projectedCellBoundAt` 延遲查詢，單鍵輸入從 $O(N)$ 降至 $O(1)$，且當呼叫端讀取 `.document`/`.segments`/`.cellBounds` 時自動物化為完全等價的結構。

**反例**：若在 UTF-16 代理對（例如 `𠀀`）內部插入，`prepareVisualEdit` 必拋出 `VISUAL_INLINE_BOUNDARY` 拒絕切分純量。

**DOM 裝飾視窗化**：移除 2,000 個頂層 `Decoration.node`，改由 `syncAllCellDomAttributes` 與 $O(1)$ 的 `syncSelectedCellDomClass` 直接維護 DOM 屬性；儲存格數 $>64$ 時，邊界與拖曳把手 `Decoration.widget` 僅渲染於選取儲存格前後 $\pm 32$ 視窗內（$\le 64$ 格保持全量渲染）。2,000 格基準中，單鍵 `dispatch + refresh` 由 **50.50 ms 降至 1.71 ms（29.5×）**。[投影實作](../../apps/frontend/src/features/visual-editor/schema.ts) · [視圖實作](../../apps/frontend/src/features/visual-editor/view.ts) · [隨機 Unicode/CRLF 等價屬性測試](../../apps/frontend/tests/editor/history-properties.test.ts)

## 工作區搜尋快取與 NTFS 同刻度寫入反例

工作區搜尋以 `(FileIdentity, RelativePath)` 為鍵，比對 `FileStamp { identity, size_bytes, last_write_time, change_time }` 決定是否重用快取位元組，並限制快取文字位元組總量 $\le 32\text{ MiB}$（LRU 驅逐）。空檔與二進位檔的文字成本為零，僅限制位元組無法限制項目數。每次插入前先移除舊鍵，驅逐至項目數小於 4096 且剩餘空間足夠，故插入後兩項上限皆成立。快取於檔案新增、搬移、複製、刪除時主動失效。

**反例（NTFS Racy-Mtime）**：若檔案在寫入後的同一個 NTFS 時間刻度內被原地覆寫為相同位元組長度，`FileIdentity`、`file_size` 與 `last_write_time` 三者皆相同，單純比對 stamp 會回傳舊內容。因此快取強制加入 25 ms 安全視窗（`RACY_FILETIME_WINDOW_TICKS = 250_000`）：凡 `now - last_write_time <= 25ms` 的檔案一律視為可能競爭中，直接從磁碟重讀而不寫入或命中快取。[實作與屬性測試](../../apps/desktop-tauri/src/services/workspace_files.rs) · [檔案時間戳查詢](../../apps/desktop-tauri/src/platform/windows_files.rs)

只看修改時間時，外部程式可同長度覆寫再還原修改時間。現在另比對同一控制代碼的 ChangeTime，兩個時間都須通過檢查，缺少變更時間時直接重讀。若檔案系統無法區分兩次變更且兩個時間皆相同，仍無法從中證明內容相同。對非零時間戳 t，當 now ≤ t 時飽和減法為零，當 now > t 時差值精確，故快取讀寫條件恰為 now > t + 250000（以數學整數計）。邊界測試以 u128 加法驗證。

**搜尋反例**：以 ASCII 位元組比較時，查詢 k 會漏掉 K。Unicode 小寫轉換不新增或移除 CR、LF，且換行會中斷希臘字母 Σ 的大小寫上下文，因此整份轉換後逐行配對可保留原行號、預覽及逐行小寫搜尋結果。測試使用 K、İ、ΟΣ、雪與混合換行。

## 冷啟動延遲初始化與執行緒安全性

`FrontendCompileState` 與 `FrontendDraftState` 改用 `OnceLock<Result<Service, Error>>`，首次視窗建立不阻塞於 `PATH` 掃描或背景編譯執行緒啟動，改於 `setup_main_window` 後在背景執行緒 `modutex-startup-warmup` 預熱。由 `OnceLock::get_or_init` 語意保證至多初始化一次、跨執行緒安全且錯誤結果可穩定傳遞；前端 `App.svelte` 亦將 `desktop.ts` 與 `workspace-files.ts` 解耦並於開啟工作台前動態預熱工作台模組，維持靜態啟動閉包低於 100 KiB 門檻。[編譯狀態](../../apps/desktop-tauri/src/state/compile.rs) · [草稿狀態](../../apps/desktop-tauri/src/state/draft.rs) · [啟動流程](../../apps/desktop-tauri/src/lib.rs) · [前端入口](../../apps/frontend/src/App.svelte)

## 歷史修復屬性測試對照

截至 5d51f50 的 222 筆提交（含 84 筆 `fix-labelled` 及所有 CI／封裝／授權／測試基礎設施修復）均已完成審查並登錄於 [perf-history.csv](perf-history.csv)，表中包含傳統回歸測試與合併記錄，尚無逐一證明每個歷史錯誤都能讓對應屬性失敗。新增套件如下。

- **文件核心與 SyncTeX**：[history_properties.rs](../../crates/document-core/tests/history_properties.rs)（解析樹包含與無重疊、前言 `\title`、隨機 UTF-16/CRLF 編輯模型等價性、負寬度 SyncTeX 反向搜尋）
- **桌面編譯快取與串流雜湊**：[cache.rs](../../apps/desktop-tauri/src/services/compile_service/cache.rs)、[compile_service.rs](../../apps/desktop-tauri/tests/unit/compile_service.rs)、[windows_files.rs](../../apps/desktop-tauri/tests/unit/windows_files.rs)、[workspace_files.rs](../../apps/desktop-tauri/src/services/workspace_files.rs)
- **前端視覺編輯、格式化與編譯前處理**：[history-properties.test.ts](../../apps/frontend/tests/editor/history-properties.test.ts)（延遲投影等價性、摘要格式化、雙語/日期/頁邊距冪等性、程式碼跳脫與換行、預覽狀態與診斷範圍、數學目錄與表格往返）
- **CI、封裝、授權與測試執行器**：[history-infra-properties.test.mjs](../../tests/scripts/history-infra-properties.test.mjs)
