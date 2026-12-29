# پیشرفت اصلاحات ممیزی

شاخه: `agent/audit-fixes` (از `main`، commit `eebf1e2`).

| شناسه | وضعیت | commit | تست | توضیح |
|---|---|---|---|---|
| N-01 | انجام شد | `d30148f` | `src/features/editor/ui/__tests__/diffLayout.test.ts` | `.kk-hist-diff` به flex column تبدیل شد؛ `DiffView` خودش `diff.css` را import می‌کند و `height:100%` دارد. بررسی در Chromium: History از 0 به 420px، Recovery از 0 به 521px؛ Overlay/Compare/Log غیرصفر |
| N-02 | انجام شد | `f69d737` | `src/features/editor/ui/__tests__/diffView.test.tsx` | خطای باز کردن سمت working داخل پنجره نمایش داده می‌شود و ادیتور/مدل‌ها dispose می‌شوند؛ سند read-only در diff هم read-only است |
| N-03 | انجام شد | `a8d8fdf` | `src/features/git/__tests__/dialogErrors.test.tsx` | متن خطای git و دکمه‌ی Retry در Compare، فهرست فایل‌های تغییرکرده و Merge |
| N-04 | انجام شد | `b07bcbf` | `src/features/editor/ui/__tests__/diffView.test.tsx` | با تست تأیید شد؛ سند dirty بدون تب هنگام بستن diff (یا عوض شدن فایل) در تب پس‌زمینه باز می‌شود و اعلان می‌دهد |
| N-05 | انجام شد | `abb7e51` | `src/features/git/__tests__/mergeApply.test.tsx` | race با تست تأیید شد (بافر قدیمی روی نتیجه نوشته می‌شد)؛ برای فایل باز، نتیجه در مدل نوشته و با `saveDoc` ذخیره می‌شود؛ برای بافر dirty قبل از باز کردن Merge هشدار داده می‌شود |
| C-01 | انجام شد (بخش TypeScript؛ ستون‌های Rust با M-01) | `3fabd8d` | `src/features/search/find/__tests__/replaceEncoding.test.ts` | `linesOf` فایل بسته را با `decodeBytes(readBytes)` می‌خواند، یعنی همان متنی که `applyWorkspaceEdit` می‌نویسد. ستونی که از متن دیگری محاسبه شده باشد «stale» شمرده و رد می‌شود (نوشته نمی‌شود) |
| C-02 | انجام شد | `3d5d8d7` | `src/features/editor/service/__tests__/saveRace.test.ts` | نسخه همراه متن گرفته می‌شود و `dirty` با آن مقایسه می‌شود؛ ذخیره‌های یک سند صف می‌شوند؛ بستن تب/پنجره اگر حین ذخیره تایپ شده باشد متوقف می‌شود |
| C-03 | انجام شد | `2ecde95`، `6a14e4a` | `src/features/explorer/__tests__/fileOpsDelete.test.ts` | همه‌ی تب‌های زیر مسیرها با یک `closeTabs` و یک سؤال بسته می‌شوند؛ Cancel یا ذخیره‌ی ناموفق کل حذف را متوقف می‌کند؛ روی ویندوز `toTrash` به Recycle Bin می‌رود (`trash.rs`، بدون crate جدید) |
| C-04 | انجام شد | `96ee6f0` | `src/features/explorer/__tests__/fileOpsRename.test.ts` | `renameDoc`: مدل جدید با URI جدید و همان متن، EOL، encoding، BOM و وضعیت dirty؛ مدل و ژورنال قدیم حذف می‌شوند؛ undo history منتقل نمی‌شود؛ Rename روی مسیری که سند dirty دارد رد می‌شود |
| C-05 | انجام شد | `bf16e56` | `src/features/editor/service/__tests__/saveConflict.test.ts` | autosave فایلِ تغییرکرده/حذف‌شده روی دیسک را (حتی قبل از خبر watcher) نمی‌نویسد؛ ذخیره‌ی دستی دیالوگ Overwrite / Reload / Compare / Cancel دارد؛ «Keep mine» mtime واقعی دیسک را می‌پذیرد؛ اعمال نتیجه‌ی Merge بدون سؤال بازنویسی می‌کند |
| C-06 | انجام شد | `ea801af` | `src/features/recovery/__tests__/exitJournal.test.ts` | `write`/`flushJournal` نتیجه برمی‌گردانند؛ اگر سندی ژورنال نشود (بیش از ۸ میلیون کاراکتر، سقف، خطای نوشتن) Save / Don't Save / Cancel برای همان فایل‌ها نشان داده می‌شود و بقیه در ژورنال می‌مانند |
| H-01 | انجام شد | `33e270b` | `src/features/editor/service/__tests__/externalRename.test.ts` | هر دو سر رویداد `renamed` روی دیسک بررسی می‌شود: مقصدِ باز مثل `modified` (reload یا `changed`) و `deleted` پاک می‌شود؛ مبدأ فقط وقتی `deleted` می‌شود که واقعاً وجود نداشته باشد. `coalesce()` تغییری لازم نداشت |
| H-02 | انجام شد | `aee7b22` | `src/features/editor/service/__tests__/externalOverflow.test.ts` | رویداد overflow با `rescan: true` می‌آید و همه‌ی سندهای زیر root دوباره بررسی می‌شوند. `notify 8.2.2` overflow ویندوز را گزارش نمی‌کرد؛ به `9.0.1` ارتقا یافت (`rust-version` 1.91) و تست `buffer_overflow_is_reported_as_a_rescan` فقط در CI ویندوز اجرا می‌شود |
| H-03 | انجام شد | `a8ec8d0` | `src/features/cleanup/__tests__/formatOnSaveSettings.test.ts` | هر formatter تنظیم خودش را بررسی می‌کند؛ `editor.formatOnSave` حذف و به `format.onSave=lsp` منتقل شد (در load و import)؛ `format.onSave` حالا scope `workspace` دارد؛ golden registries به‌روز شد |
| H-04 | انجام شد | `a6be053` | `src/features/editor/service/__tests__/trimWhitespace.test.ts` | سقف 999 برداشته شد؛ در `.cs`/`.csx` خطوطی که داخل رشته‌ی verbatim/raw تمام می‌شوند دست نمی‌خورند؛ خطای tokenizer در `@""""` (raw فرض می‌شد) اصلاح شد |
| H-05 | انجام شد | `d0bee1b` | `src/features/lsp/applyWorkspaceEdit.resourceOps.test.ts` | `create` روی فایل موجود بدون `overwrite`/`ignoreIfExists` fail می‌شود (`applied:false`، کل ویرایش rollback)؛ با `ignoreIfExists` رد می‌شود؛ با `overwrite` (که بر `ignoreIfExists` غالب است) بایت‌های قبلی برای Undo نگه داشته می‌شوند. rename با overwrite فایل/پوشه‌ی جایگزین‌شده و delete محتوای فایل یا کل پوشه (فایل‌ها و پوشه‌های خالی) را برای Undo نگه می‌دارند. Undo اگر در آن مسیر چیز جدیدی نوشته شده باشد دست نمی‌زند (skipped). 7 از 13 تست روی کد قبلی fail می‌شد |
| H-06 | انجام شد | (بعد از push) | `tests/codeSplitBuild.test.ts` | `viteSingleFile()` و وابستگی `vite-plugin-singlefile` حذف شد؛ build دسکتاپ حالا code splitting معمولی Vite است (`dist/index.html` + `dist/assets/*`). `scripts/report-size.mjs` و `scripts/check-bundle.mjs` (شامل `--assert-only` که همه‌ی chunkها را برای کد دمو می‌گردد) روی `dist/` چندتکه کار می‌کنند و `scripts/vite.report.config.mjs` (build جدای گزارش) حذف شد. 5 از 8 تست روی کد قبلی fail می‌شد |
| M-01 | انجام شد | `f15a0bd` | تست‌های Rust در `search_core.rs`: `utf16_files_are_searched_not_skipped_as_binary`، `windows_1256_files_are_decoded_like_the_editor`، `valid_utf8_persian_and_bom_keep_their_columns`، `nul_bytes_outside_utf16_are_still_binary` | `scan_file` مثل `decodeBytes` عمل می‌کند: BOM، UTF-16 بدون BOM (همان آستانه‌ها)، UTF-8 معتبر، وگرنه Windows-1256 با `encoding_rs 0.8.35` (crate جدید؛ `Cargo.lock` به‌روز شد، فقط `cfg-if` وابسته). NUL در فایل غیر UTF-16 همچنان باینری است. ستون‌های جستجو حالا با ستون‌های برنامه‌ریزی Replace (C-01) یکی‌اند |
| M-02 | انجام شد | `c75a9f0` | `src/features/git/__tests__/mergeEncoding.test.tsx` | برای فایلی که در ادیتور باز نیست، encoding و BOM نسخه‌ی working (با `decodeBytes`) نگه داشته و با `encodeText` و `{atomic:true}` نوشته می‌شود (UTF-8 با BOM و Windows-1256 بایت‌به‌بایت تأیید شد). اگر نتیجه کاراکتری دارد که encoding فایل ندارد (مثلاً emoji در 1256) به‌جای `?` فایل UTF-8 نوشته و هشدار داده می‌شود؛ جایگزینی ی/ک در 1256 مثل ذخیره‌ی ادیتور اعلان info می‌دهد. فایل باز از قبل با `saveDoc` و encoding سند ذخیره می‌شد (N-05) |
| M-03 | انجام شد | `3948470` | `src/platform/__tests__/tauriFsAtomic.test.ts`؛ تست‌های Rust در `fs.rs`: `write_atomic_replaces_a_file_and_leaves_no_temp_file`، `write_atomic_creates_a_missing_file_and_refuses_a_directory`، `write_atomic_refuses_a_read_only_file_and_keeps_it_intact`، و فقط ویندوز: `write_atomic_keeps_the_hidden_and_system_attributes`، `write_atomic_keeps_an_explicit_acl` | `TauriFs.writeBytes` به‌جز `atomic:false` صریح همیشه atomic است (header برابر `1`)؛ `writeText` پارامتر `opts` گرفت. `.csproj`/`.sln`/Resx/newItem/legacySync همه از همین مسیر می‌روند (هر کدام اصلاح جدا لازم نبود). استثناهای صریح `atomic:false`: فایل‌های پوشه‌ی موقت Scratch (probe/csproj/Program/ScratchInit) و ورودی موقت اعتبارسنجی GLSL. در Rust: تمپ فایل با همان hidden/system اصلی ساخته می‌شود و روی ویندوز جایگزینی با `ReplaceFileW` (ACL و ویژگی‌ها را حفظ می‌کند؛ در صورت خطا برمی‌گردد به `rename`)؛ فیچر `Win32_Storage_FileSystem` به `windows-sys` اضافه شد (`Cargo.lock` تغییر نمی‌کند؛ `cargo metadata --locked` موفق). سه تست قابل‌حمل Rust روی لینوکس در crate موقت pass شد و کد ویندوز برای target ویندوز type-check شد؛ تست‌های ACL/hidden و `ReplaceFileW` فقط در CI ویندوز اجرا می‌شوند |
| M-04 | انجام شد | `2cdbea4` | `src/features/editor/service/__tests__/watcherLifecycle.test.ts` | watcherهای در حال ساخت در Map نگه داشته می‌شوند؛ با `docEvents.disposed` هم prune می‌شود؛ watcher دیرآماده‌شده نشت نمی‌کند. همچنین باز شدن workspace دیگر پوشه‌ی والد را watch نمی‌کند (`<root>/.`) |
| M-05 | انجام شد | `0069c4a` | `src/features/editor/service/__tests__/reloadEol.test.ts` | EOL در Reload در هر دو جهت (بر اساس اکثریت) تنظیم و `savedVersion` بعد از آن گرفته می‌شود |
| M-06 | انجام شد | `2abd0b1` | `src/features/explorer/__tests__/fileOpsRename.test.ts` | Rename/Move روی اجتماع تب‌ها و اسناد پیمایش می‌کند؛ بخش Delete قبلاً با C-03 (بستن بر اساس تب‌ها) حل شده بود |
| M-07 | انجام شد | `f730cdf` | `src/features/project/__tests__/fileIndexQueue.test.ts` | رویدادهای watcher حین ایندکس اولیه در صف می‌مانند (سقف ۱۰۰هزار؛ بیشتر از آن ایندکس دوباره ساخته می‌شود) و قبل از `ready` به ترتیب اعمال می‌شوند؛ `stop()`/`start()` صف را پاک می‌کند. روی کد قبلی دو تست fail می‌شد |
| M-08 | انجام شد | `7c30a0a` | تست‌های Rust در `fs.rs`: `delete_after_rename_also_reports_the_old_path`، `delete_after_from_to_rename_halves_also_reports_the_old_path`، `delete_after_rename_of_a_new_file_reports_only_the_new_path`، `rename_without_delete_and_plain_delete_are_unchanged` | در `coalesce()` حذفِ مقصدِ یک Rename، مبدأ را هم `deleted` می‌کند (مگر مبدأ در همان پنجره ساخته شده باشد که چیزی گزارش نمی‌شود). closure `set` به تابع `set_state` تبدیل شد تا حالت قبلی خوانده شود. در سندباکس تابع و تست‌ها در یک crate موقت کامپایل شدند: ۴ تست pass و ۳ تا روی منطق قبلی fail؛ crate اصلی Tauri کامپایل نشد و تأییدش با CI است |
| M-09 | انجام شد | `e3566a5` | `src/features/recovery/__tests__/hotExitDiskChange.test.ts` | در حالت `remember` فایل تغییرکرده یا حذف‌شده به‌صورت خودکار بازیابی نمی‌شود و به دیالوگ مقایسه می‌رود؛ ورودی ژورنالش تا تصمیم کاربر کنار گذاشته می‌شود؛ پس از Recover سند `external: changed` می‌ماند (autosave خاموش، ذخیره‌ی دستی سؤال می‌کند) که در بازیابی پس از crash هم اعمال می‌شود |
| M-10 | انجام شد | `7bc66b7` | `src/features/editor/service/__tests__/saveLossy.test.ts` | ذخیره‌ی دستی: «Save as UTF-8» / «Save with ?» / Cancel؛ autosave چیزی نمی‌نویسد و برای هر سند یک بار هشدار می‌دهد |
| M-11 | انجام شد | `1f63329` | `src/features/editor/service/__tests__/autosaveFormat.test.ts` | ذخیره‌ی خودکار (هر دو حالت onBlur و afterDelay) با `auto:true`: بدون formatter و بدون dotnet format پس از ذخیره؛ خطوط دارای cursor از Trim و final newline مستثنا هستند |
| I-01 | انجام شد؛ CI سبز | `1feda5f` | `tests/ciRustTests.test.ts` | job «rust tests (windows)» در `ci-check.yml`: `cargo test --locked`؛ `cargo clippy` فعلاً `continue-on-error` |
| I-02 | انجام شد (CI در انتظار) | `75da212` | تست‌های Rust در `src-tauri/src/lsp_pin.rs`: `a_wrong_hash_is_rejected`، `a_tampered_package_with_the_pinned_version_is_refused`، `a_missing_file_is_refused_not_accepted`، `the_default_install_is_the_pinned_version_even_when_nuget_has_a_newer_one` و غیره؛ و `tests/roslynPin.test.ts` | نسخه‌ی `5.13.0-1.26514.10` (همان نسخه‌ی fallback قبلی ریپو، یعنی آخرین نسخه‌ای که نویسندگان در کد داشتند) با SHA-512 پین شد. هش از دانلود واقعی nupkg از nuget.org محاسبه و با `packageHash` که API رجیستری NuGet منتشر می‌کند مقایسه شد (یکسان). نصب پیش‌فرض همین نسخه را می‌گیرد و قبل از extract هش را بررسی می‌کند؛ در عدم تطابق فایل پاک و نصب رد می‌شود. به‌روزرسانی اختیاری شد: پارامتر `latest` در `lsp_install` و `provisioner.install`، دکمه‌ی «Update to latest» (فقط Roslyn؛ بدون هش، فقط HTTPS) و دکمه‌ی «Reinstall tested version». crate جدید `sha2 = "0.11"` (همان 0.11.3 که قبلاً در `Cargo.lock` بود؛ فقط یک خط به وابستگی‌های `kekenik-code` اضافه شد، `cargo metadata --locked` موفق) |
| D-01 | در انتظار | - | - | - |
| D-02 | در انتظار | - | - | - |
| D-03 | در انتظار | - | - | - |
| D-04 | در انتظار | - | - | - |
| D-05 | در انتظار | - | - | - |
| L-01 | انجام شد | (بعد از push) | `tests/versionSync.test.ts` | `LspClient` از `APP_VERSION` استفاده می‌کند. `package.json`/`package-lock.json` از 0.2.0 به 0.0.20 رفتند (همان نسخه‌ی `version.ts`، `tauri.conf.json`، `Cargo.toml`، `Cargo.lock`؛ مصرف‌کننده‌ی دیگری از 0.2.0 نبود، `scripts/check-plugins.mjs` فقط `package.json` را برای سازگاری افزونه‌ها می‌خواند و همه‌ی `engines.kekenik` ها ≤0.0.20 هستند). اسکریپت جدید `scripts/set-version.mjs` هر شش فایل را همگام می‌کند و workflow‌ی release به‌جای regexهای PowerShell آن را اجرا می‌کند (`--check` برابری را بررسی می‌کند). 3 از 4 تست روی کد قبلی fail می‌شد؛ اجرای واقعی workflow (pwsh روی ویندوز) در release بعدی دیده می‌شود |
| L-02 | انجام شد | `4df6ec5` | `src/features/git/__tests__/runnerStderr.test.ts` | هر فرآیند یک `TextDecoder` با `{stream:true}` دارد (در هر نقطه‌ی شکستن chunk، حتی بایت‌به‌بایت، متن فارسی/emoji سالم است؛ روی کد قبلی fail می‌شد) و به‌جای `join` در هر chunk شمارنده‌ی طول نگه داشته می‌شود؛ بایت ناقص آخر هنگام خروج flush می‌شود. رفتار سقف (حدود ۲۰۰هزار کاراکتر، آخرین chunk کامل) حفظ شد |
| L-03 | انجام شد | `9c77e90` | `src/features/project/__tests__/fileIndexDrop.test.ts` | حذف‌های یک batch جمع می‌شوند (با شماره‌ی رویداد، تا «حذف سپس ساخت دوباره» درست بماند) و Set فقط یک بار پیمایش می‌شود؛ والدها با جست‌وجوی Map بررسی می‌شوند. benchmark با ۱۰۰هزار فایل و ۲هزار حذف: حدود ۳٫۳ ثانیه قبل از اصلاح (fail) و حدود ۰٫۱۷ ثانیه بعد (شامل debounce ۱۰۰ms؛ در سندباکس این ماشین) |
| L-04 | انجام شد | `9224490` | `src/features/lsp/DocumentSync.didSave.test.ts` | `didSave` فقط از `saveEvents.afterSave` فرستاده می‌شود؛ ذخیره‌ای که حین آن تایپ شده هم حالا گزارش می‌شود؛ Reload دیگر `didSave` نمی‌فرستد |
| L-05 | انجام شد | `f031769` | `src/features/editor/service/__tests__/groupsPathCase.test.ts` | `closeTab`، `activateTab`، `setPinned`، `moveTab` از `same()` استفاده می‌کنند و املای ذخیره‌شده‌ی تب را نگه می‌دارند |
| L-06 | انجام شد | `6b961a9` | تست Rust `packages_dir_is_skipped_next_to_any_solution_file` در `search_core.rs` | `has_solution` علاوه بر `.sln`، `.slnx` و `.slnf` را هم می‌شناسد (بدون حساسیت به حروف)؛ روی کد قبلی تست fail می‌شد |

## یادداشت‌ها

### مرحله 0 (I-01)
- CI برای `1feda5f` (run 52509248889، تلاش دوم): همه‌ی jobها سبز. در «rust tests (windows)»، 30 تست pass شد (از جمله `search_core`).
- تلاش اول: «fixture accuracy (.NET 10)» در `CpuAccuracyTests.CpuRatio_splits_75_25_and_points_at_the_source` (net10.0، خط 73) fail شد و با اجرای دوباره، بدون تغییر کد، pass شد. تست ناپایدار (flaky) و خارج از محدوده‌ی I-01 است.
- `cargo clippy` بدون خطا و با 8 هشدار تمام می‌شود؛ پس از رفع آن‌ها می‌توان `continue-on-error` را برداشت (و `-D warnings` افزود).
- manifest مربوط به Common Controls v6 فقط در CI کنار باینری تست گذاشته می‌شود (`build.rs` تغییر نکرده). احتمالاً `cargo test` محلی روی ویندوز بدون آن با خطای `0xC0000139` اجرا نمی‌شود (در این ریپو آزمایش نشده).

### مرحله 1 (N-01 تا N-05)
- N-01 در Chromium headless با harness موقت (commit نشده) و platform وب بررسی شد، نه در WebView2 ویندوز.
- مشاهده‌شده و خارج از محدوده (اصلاح نشده): `MergeDialog` برای فایلی که در ادیتور باز **نیست** نتیجه را همیشه UTF-8 بدون BOM می‌نویسد؛ encoding اصلی (مثلاً UTF-8 با BOM یا windows-1256) حفظ نمی‌شود. برای فایل باز، encoding سند حفظ می‌شود.
- مشاهده‌شده و اصلاح نشده: `CliGitService.readFile` برای هر exit غیرصفر `null` برمی‌گرداند، پس بعضی خطاهای `git show` هنوز به‌صورت سمت خالی دیده می‌شوند (برای تعارض‌های حذف/تغییر، `null` رفتار درست است).
- CI برای `abb7e51` (run 52522911563): همه‌ی jobها سبز. `npm test` محلی: 143 فایل pass (1 skip)، 4773 تست pass، 324 skip.

### مرحله 2 (C-02, C-05, M-11, M-10, M-05)
- تست‌ها با Monaco و دیسک جعلی (`src/features/editor/service/__tests__/fakes.ts`) اجرا می‌شوند؛ رفتار دیالوگ‌ها و autosave در برنامه‌ی واقعی (Tauri/WebView2 و Monaco واقعی) آزمایش نشده است.
- `npm test` محلی: 148 فایل pass (1 skip)، 4791 تست pass، 324 skip. `npm run typecheck` بدون خطا.
- تشخیص تغییر خارجی بر اساس mtime است؛ اگر فقط mtime عوض شود (بدون تغییر محتوا) هم سؤال می‌شود. تغییری که بین آخرین `stat` و نوشتن رخ دهد تشخیص داده نمی‌شود.
- CI برای `0069c4a` (run 52589113200): همه‌ی jobها سبز.

### مرحله 3 (H-03, H-04, L-04)
- `npm test` محلی: 151 فایل pass (1 skip)، 4808 تست pass، 324 skip. `npm run typecheck` بدون خطا.
- CI برای `9224490` (run 52594290919): همه‌ی jobها سبز.
- تست‌ها با Monaco، دیسک و language server جعلی اجرا می‌شوند؛ رفتار در برنامه‌ی واقعی (Tauri/WebView2، Monaco واقعی، Roslyn) آزمایش نشده است.
- H-03: کاربری که `editor.formatOnSave` روشن داشت، حالا `format.onSave=lsp` دارد و C# او فرمت می‌شود (قبلاً عملاً نمی‌شد). اگر `xaml.format.onSave` روشن باشد، XAML هم دیگر به تنظیم دوم نیاز ندارد.
- H-04: تشخیص رشته‌های چندخطی فقط برای C# است (نه VB/F#). خطی که داخل interpolation یک رشته‌ی چندخطی تمام شود هم محافظه‌کارانه دست نمی‌خورد.
- مشاهده‌شده و اصلاح نشده: مرحله‌ی `trimWhitespace` در Code Cleanup (`cleanup/textSteps.ts`) داخل رشته‌های verbatim/raw را هم trim می‌کند.
- مشاهده‌شده و اصلاح نشده: `xaml/preview/runtime.ts` (`onSaved`) و `xaml/codebehind/triggers.ts` هم `dirtyChanged` با حالت clean را «ذخیره» فرض می‌کنند (الگوی مشابه L-04).

### مرحله 4 (C-03, C-04, M-06, L-05)
- `npm test` محلی: 154 فایل pass (1 skip)، 4826 تست pass، 324 skip. `npm run typecheck` بدون خطا.
- CI برای `f031769` (run 52600247138): همه‌ی jobها سبز. در «rust tests (windows)»، 33 تست pass شد؛ تست `trash::tests` وجود رکورد پوشه‌ی فارسی را در Recycle Bin بررسی می‌کند.
- تست‌های TypeScript با Monaco و دیسک جعلی اجرا می‌شوند؛ Delete/Rename در برنامه‌ی واقعی (Tauri/WebView2 و Monaco واقعی) آزمایش نشده است.
- آزمایش نشده: دیالوگ سیستمی ویندوز برای درایو شبکه/USB که Recycle Bin ندارد (`FOF_WANTNUKEWARNING`)، و مسیرهای بلند در برنامه‌ی واقعی.
- محدودیت C-04: undo history پس از Rename سند dirty از بین می‌رود. ژورنال جدید با تأخیر معمول نوشته می‌شود. اگر ذخیره‌ای دقیقاً در حال نوشتن باشد و همان لحظه Rename انجام شود، ممکن است فایل قدیمی دوباره ساخته شود (اصلاح نشده).
- محدودیت C-03: اگر کاربر «Don't Save» بزند و خود حذف بعداً fail شود، تغییرات ذخیره‌نشده برنمی‌گردند.
- بررسی نشده: XAML preview هنگام Rename سند dirty (حالا مثل سند clean، رویداد `disposed` برای مسیر قدیم رخ می‌دهد).
- مشاهده‌شده و اصلاح نشده: Delete در Asset Manager (`assets/assetActions.ts`) تب‌های باز فایل حذف‌شده را نمی‌بندد.

### مرحله 5 (C-06, M-09, H-01, H-02, M-04)
- `npm test` محلی: 159 فایل pass (1 skip)، 4850 تست pass، 324 skip. `npm run typecheck` بدون خطا.
- تست‌های TypeScript با Monaco، دیسک و watcher جعلی اجرا می‌شوند. آزمایش نشده در برنامه‌ی واقعی (Tauri/WebView2/ویندوز): دیالوگ هنگام بستن پنجره، دیالوگ مقایسه‌ی Hot Exit، ذخیره‌ی atomic ابزارهای دیگر (`move /Y`)، branch switch با بیش از ۲۰هزار فایل.
- H-02: `notify` از 8.2.2 به 9.0.1 (تغییر نسخه‌ی major؛ `Cargo.lock` به‌روز و به فرمت 4 رفت). در سندباکس فقط کاربرد API و تست overflow در یک crate موقت برای target ویندوز type-check شد؛ compile کامل و اجرای تست در CI است. این‌که تست با notify 8 واقعاً fail می‌شود اجرا نشده (بر اساس کد: backend ویندوز `bytes_written` را نادیده می‌گرفت).
- M-09: ورودی‌های دارای تعارض با نام `<hash>-<savedAt>.json` کنار گذاشته می‌شوند تا ویرایش بعدی آن‌ها را بازنویسی نکند.
- C-06: حالت مرورگر (`beforeunload`) همچنان در `remember` سؤال نمی‌کند (برنامه‌ی دسکتاپ از `requestExit` استفاده می‌کند).
- مشاهده‌شده و اصلاح نشده: در بازیابی پس از crash (`files.hotExit=off`)، اگر کاربر «Decide Later» بزند و همان فایل را ویرایش کند، ورودی قدیمی ژورنال بازنویسی می‌شود.
- CI برای `2cdbea4` (run 52607781690): همه‌ی jobها سبز. در «rust tests (windows)»، 34 تست pass شد (از جمله `buffer_overflow_is_reported_as_a_rescan`).

### مرحله 6 (C-01, M-01, M-02, L-06)
- `npm test` محلی: 161 فایل pass (1 skip)، 4856 تست pass، 324 skip. `npm run typecheck` بدون خطا.
- تست‌های Rust در سندباکس فقط برای `search_core.rs` اجرا شدند: فایل در یک crate موقت (خارج از ریپو، با همان نسخه‌های regex/ignore/globset/encoding_rs) کامپایل شد؛ 13 تست pass و تست‌های جدید روی کد قبلی fail شدند. crate اصلی Tauri کامپایل نشد؛ تأیید آن با CI است.
- `encoding_rs` با `cargo update -p encoding_rs --precise 0.8.35` روی 0.8.35 پین شد تا `Cargo.lock` فقط یک crate اضافه کند (نسخه‌ی جدیدتر سه وابستگی دیگر می‌آورد). `cargo metadata --locked` موفق است.
- C-01: ستون‌ها فقط وقتی درست‌اند که Rust و TypeScript متن را یکسان رمزگشایی کنند؛ این با M-01 تأمین شد. ستونِ جستجوی قدیمی (یا حالت وب `memorySearch.ts` که هنوز `readText`/UTF-8 می‌خواند) در برنامه‌ریزی «stale» شمرده و رد می‌شود و هیچ‌وقت در جای اشتباه نوشته نمی‌شود. `memorySearch.ts` تغییر نکرد (لایه‌ی platform به features وابسته نمی‌شود).
- در تست C-01 ستون‌ها 1-based هستند (UTF-8: 16، Windows-1256: 17)؛ اعداد 15/16 در شرح مورد 0-based بودند.
- M-01: فایل UTF-16 با تشخیص بدون BOM همان آستانه‌های `sniffUtf16WithoutBom` ادیتور را دارد. فایل باینری با NUL که UTF-16 نیست هنوز رد می‌شود. فایل با BOM یا الگوی UTF-16 که در واقع باینری باشد (نادر) جستجو می‌شود.
- مشاهده‌شده و اصلاح نشده: `cargo fmt --check` روی کل `src-tauri` از قبل تفاوت دارد (ریپو با rustfmt فرمت نشده)؛ فرمت فایل‌ها تغییر داده نشد.
- CI برای `e73c36c` (run 52614106515، آخرین commit کد): همه‌ی jobها سبز. در «rust tests (windows)»، 39 تست pass شد (از جمله تست‌های جدید `search_core`). تلاش اول: «fixture accuracy (.NET 10)» با همان تست ناپایدار `CpuAccuracyTests.CpuRatio_splits_75_25_and_points_at_the_source` (net8.0) fail شد و با rerun بدون تغییر کد pass شد.

### مرحله 7 (M-03, M-08, M-07, L-02, L-03)
- `npm test` محلی: 165 فایل pass (1 skip)، 4872 تست pass، 324 skip. `npm run typecheck` بدون خطا.
- CI برای `3948470` (run 52621391670، آخرین commit کد): همه‌ی jobها سبز. در «rust tests (windows)» 48 تست pass شد، از جمله `delete_after_rename_*` (M-08) و `write_atomic_*` شامل `write_atomic_keeps_the_hidden_and_system_attributes` و `write_atomic_keeps_an_explicit_acl` (M-03).
- Rust: `rustup` حداقلی نصب شد؛ تست‌های M-08 و بخش قابل‌حمل M-03 قبل از CI در crate موقت (خارج از ریپو) اجرا شدند. تست‌های M-08 روی منطق قبلی fail می‌شدند (۳ از ۴). ثابت `ReplaceFileW` در `windows-sys 0.61` با نام `REPLACEFILE_IGNORE_MERGE_ERRORS` است (با type-check برای target ویندوز پیدا شد).
- M-03: آزمایش نشده که تست ACL/hidden بدون `ReplaceFileW` و بدون تنظیم ویژگی‌ها در تمپ فایل fail می‌شود (کد قبلی روی ویندوز اجرا نشد). اگر `ReplaceFileW` خطا بدهد، به `rename` برمی‌گردد (ACL آن حالت حفظ نمی‌شود، hidden/system حفظ می‌شود). `REPLACEFILE_IGNORE_MERGE_ERRORS` یعنی اگر دسترسی WRITE_DAC نباشد، ذخیره موفق است ولی ACL حفظ نمی‌شود.
- M-03: پیش‌فرض atomic برای همه‌ی نویسنده‌های `writeBytes` بدون `atomic` (مثلاً خروجی نمودار، `.gitignore`، `launchSettings.json`، cache decompile) هم اعمال شد. هر نوشتن atomic یک `fsync` و یک تمپ فایل `.<name>.kk<pid>-<n>.tmp` کنار فایل دارد؛ watcher آن را به‌صورت create/rename می‌بیند. hard link و alternate data stream روی مسیر fallback (بدون ReplaceFileW) حفظ نمی‌شود. «همه‌ی مسیرها را دستی اجرا کن» انجام نشد (برنامه‌ی ویندوزی اجرا نشد)؛ فقط تست‌های واحد و CI.
- M-07: اگر در حین ایندکس بیش از ۱۰۰هزار رویداد برسد، صف دور ریخته و ایندکس یک بار دوباره ساخته می‌شود. در پروژه‌ی واقعی بزرگ آزمایش نشد (فقط تست با دیسک جعلی).
- L-03: زمان benchmark به ماشین بستگی دارد (آستانه‌ی تست 1200ms است؛ کد قبلی در سندباکس حدود 3300ms بود). تست `fileIndexDrop` ترتیب «حذف سپس ساخت دوباره» و Rename را هم بررسی می‌کند.
- مشاهده‌شده و اصلاح نشده: `coalesce()` اگر مبدأ Rename در همان پنجره `modified` شده باشد، `modified` مبدأ را هم بدون تغییر می‌فرستد (فقط در حالت Remove پس از Rename مبدأ `deleted` می‌شود).

### مرحله 8 (H-05, L-01, I-02)
- `npm test` محلی: 168 فایل pass (1 skip)، 4894 تست pass، 324 skip. `npm run typecheck` بدون خطا.
- CI برای `b701710` (run 52627345030، آخرین commit کد): همه‌ی jobها سبز. در «rust tests (windows)» 56 تست pass شد، از جمله 8 تست `lsp_pin::tests::*`.
- H-05: تست‌ها با دیسک جعلی درون‌حافظه و Monaco/EditorService جعلی اجرا می‌شوند، نه برنامه‌ی واقعی. حد نگه‌داری برای Undo: 20هزار فایل / 64MB؛ بیشتر از آن حذف پوشه (یا rename روی پوشه) به‌جای از دست رفتن بی‌Undo رد می‌شود و کل ویرایش rollback می‌شود. symlinkهای داخل پوشه دنبال و بازگردانده نمی‌شوند. `create` با overwrite روی سندی که در ادیتور باز است، آن را reload نمی‌کند (مثل قبل؛ watcher خبر می‌دهد).
- L-01: `package.json` به 0.0.20 رفت (نه برعکس)، چون سه فایل دیگر و فایل‌های release همین را دارند. workflow‌ی release در pwsh `node scripts/set-version.mjs` را اجرا می‌کند؛ این مسیر فقط با تست محلی اسکریپت و `lint:workflows` بررسی شد و تا release بعدی روی ویندوز اجرا نشده.
- I-02: نسخه‌ی پین‌شده «تست‌شده» به این معنی است که همان نسخه‌ی fallback قبلی ریپو است؛ من Roslyn را در برنامه اجرا نکردم (ویندوز/.NET نبود). SHA-512 روی nupkg واقعی محاسبه و با NuGet مطابق بود، و تست محلی (crate موقت) با فایل واقعی pass شد. فقط `lsp_pin.rs` در crate موقت کامپایل شد؛ تغییرات `lsp_install.rs` (تابع‌های وابسته به Tauri) فقط با CI تأیید شده‌اند. مسیر کامل دانلود+هش در برنامه‌ی واقعی آزمایش نشده. «Update to latest» بدون هش است (فقط HTTPS) و در لاگ «unverified» ثبت می‌شود. نصب پیش‌فرض/«Reinstall tested version» نسخه‌های جدیدتر نصب‌شده‌ی قبلی را هم پاک می‌کند (رفتار قبلی پاک‌سازی نسخه‌های دیگر).
- `cargo fmt` اجرا نشد (rustfmt نصب نیست و ریپو از قبل فرمت نشده است).

### مرحله 9 (H-06)
- اندازه‌ی JS اولیه (همان سورس‌ها): قبل = `dist/index.html` تک‌فایل حدود 9.42 MB (عدد CI در `docs/plugins/BASELINE.md`؛ build تک‌فایل در این سندباکس با heap=1500MB با OOM کشته شد و با 1000MB بعد از 10 دقیقه تمام نشد، پس دوباره اندازه‌گیری نشد). بعد = entry به‌تنهایی 2.00 MB خام / 588 KB gzip (`index-*.js`، بدون static import دیگر)؛ مجموع 419 chunk جاوااسکریپت 9.30 MB خام / 2.85 MB gzip که lazy بارگذاری می‌شوند (Monaco `editor.api` 2.86 MB، xterm، پروفایلر، GLSL و ... جدا).
- `NODE_OPTIONS=--max-old-space-size=1500 npm run build` بعد از حذف singlefile هم در سندباکس کشته شد (Killed، حدود ۱ دقیقه)؛ با 1200MB در 3.5 دقیقه کامل شد. مقدار 6144 در `.npmrc` و workflowها دست نخورد (فقط توضیحات).
- Chromium headless (در `/tmp`، با سرور ایستا و همان CSP فایل `tauri.conf.json` + hash اسکریپت inline مثل Tauri): بدون خطای console و بدون `securitypolicyviolation`؛ شروع 90 درخواست (83 فایل JS، 2.58 MB خام) به‌جای parse کردن یکجای 9.4 MB؛ صفحه‌ی Welcome و استایل (CSS خارجی) درست رندر شد؛ دیالوگ New Solution (chunk تنبل) بدون CSP error باز شد. فقط هشدار انتظار‌شده‌ی حالت مرورگر «This needs the Kekenik Code desktop app» (dotnet).
- بررسی نشده: Monaco/worker inline (`?worker&inline` از blob)، xterm، پنجره‌های float (`ChildWindow` لینک `<link rel=stylesheet>` را با href مطلق کپی می‌کند و تست ساختاری دارد) و CSP واقعی Tauri/WebView2 در برنامه‌ی ویندوز؛ زمان cold start و RAM روی ویندوز ضعیف اندازه‌گیری نشد.
- مشاهده‌شده و اصلاح نشده: JS اولیه (588 KB gzip) از بودجه‌ی نرم 350 KB در `check-bundle.mjs` بیشتر است (در `DECISIONS.md` عدد قبلی حدود 334 KB بود)؛ باید بررسی شود چه چیزی eager وارد entry شده.
