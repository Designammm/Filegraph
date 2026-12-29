# FILEGRAPH
## A Manifesto for an Evidence-Driven File and Knowledge System
### Version 1.1 · Working Manifesto · December 2026
### Reconciled with the V01.9 source audit

---

# ENGLISH

## 1. We do not need another folder tree.

Files are not isolated objects. They are fragments of work, memory, research, decisions, culture, and intent.

A folder tells us where something was placed. It rarely tells us what it means, why it matters, what it belongs to, or how it connects to everything else.

**The structure of our digital world should emerge from the meaning and relationships of its contents — not only from the paths where they happen to live.**

## 2. The file is the evidence. The graph is the context.

A file is a source, not merely a node on a screen. Its name, location, metadata, content, history, and relationships can all provide evidence.

The graph is a navigable model of context: projects, topics, references, dependencies, versions, origins, and meaningful proximity.

A connection should have a reason. A relationship should be explainable. Similarity is a clue, not proof.

## 3. Intelligence must show its work.

Automation without provenance becomes guesswork with a user interface.

Every meaningful suggestion should be traceable to the evidence that produced it. Confidence must express uncertainty, not disguise it. Conflicting evidence must remain visible.

V01.9 defines evidence sources, extracted facts, content representations, classification decisions, confidence, and typed relationship evidence. These structures establish a basis for traceability; they do not prove that every suggestion or relationship is fully evidence-backed in the interface.

AI may identify patterns, propose classifications, reveal connections, and help interpret large collections. It does not become the owner of the truth.

**The system may recommend. The evidence must support. The human decides.**

## 4. Human judgment is not legacy data.

A person's tags, links, classifications, corrections, and decisions are accumulated knowledge.

Rescanning must not erase them. A model update must not silently overrule them. A new algorithm must not treat a human decision as an inconvenience to be cleaned up.

The V01.9 data model distinguishes source-derived information, system classification, AI suggestions, and human verification or edits. It also carries locks, verification flags, classification history, and manual relationships.

This is a real foundation, not a claim that every conflict-resolution path is complete.

## 5. Structure should be discovered, tested, and revised.

No universal taxonomy can describe every person's work.

Filegraph already represents several classification dimensions separately:
- Domain: Files & Assets, Knowledge, Tasks & Projects, Tools & Systems, Archive & Backup.
- PARA: Project, Area, Resource, Archive.
- GTD: Inbox / Clarify, Next Action, Waiting, Reference, Done.
- Additional context: tags, asset role, project references, and Johnny Decimal suggestions.

These dimensions can coexist. They should not be collapsed into one label or mistaken for one another.

The system should make structure easier to discover and revise — not turn an early guess into permanent bureaucracy.

## 6. Local means local.

Personal files, professional work, unfinished ideas, and private archives deserve control.

V01.9 is an offline-capable browser application with local workspace persistence through IndexedDB and a localStorage fallback. It supports multiple vaults, JSON import/export, and locally stored workspace data. Its optional Ollama integration is restricted in code to loopback addresses; imported configurations do not automatically enable it.

These are concrete local-first safeguards. They do not guarantee that every future integration, browser environment, or workflow will be offline by default.

The user should know where their data lives, what is being processed, what leaves the device, and what action is about to happen.

## 7. No action without a plan.

Understanding a file collection and changing it are two different responsibilities.

A suggestion to reorganize is not permission to move. A duplicate warning is not permission to delete. A classification is not a filesystem command.

V01.9 defines data structures for operation plans, approval, validation, execution states, conflicts, and rollback hints. The source audit does not establish a complete, user-facing operation-planning and execution workflow. That capability remains a requirement, not a finished feature.

Every consequential operation must be previewed, validated, and explicitly approved. Its outcome must be recorded. Recovery must be considered before execution.

**The system can prepare the move. It cannot assume the authority to make it.**

## 8. Complexity belongs in the model, not in the user's way.

A powerful system does not need to look complicated.

The interface should reveal useful context at the moment it is needed, keep uncertainty legible, and make review and correction direct. It should not bury the user under dashboards, labels, or artificial activity.

The graph should clarify, not perform intelligence theatre.

## 9. Evolve without erasing.

Filegraph is an evolving system. Its architecture, data, and capabilities will change.

V01.9 includes a versioned workspace schema, a V1-to-V2 migration path, migration recovery snapshots, preservation of unknown top-level fields, JSON import/export, and regression tests covering important compatibility and migration cases.

The source contains these tests; this manifesto does not claim they have been executed successfully in the current environment. Nor does a migration test prove that every real-world dataset or browser failure case is covered.

Progress is measured by adding capability while preserving what works and what users have entrusted to the system.

Prefer additive evolution, reversible changes, explicit migrations, and continuous regression testing.

The past work is not disposable scaffolding. It is the foundation.

## 10. The ambition

Filegraph aims to become a personal, inspectable map of digital work and knowledge: a system that helps people see what they have, understand how it connects, recognize what is missing, and decide what deserves attention.

Not a file manager with an AI button.

Not an opaque AI that takes control of an archive.

**A living map of digital context — built from evidence, governed by human judgment, and owned by the person who uses it.**

---

## V01.9 — IMPLEMENTATION REALITY

This is a source-level assessment of the supplied V01.9 audit file, not a runtime test report.

### Present in the audited source

- A React 19 and TypeScript application built with Vite.
- A file graph with classification dimensions, tags, manual links, and graph-edge types.
- A multi-vault workspace model with IndexedDB persistence and localStorage fallback.
- Workspace JSON import/export and migration recovery snapshots.
- A V2 schema with a V1-to-V2 migration path, normalization, and preservation of unknown top-level fields.
- Data structures for evidence, extracted facts, content representations, classification history, confidence, verification, and processing states.
- Typed semantic-relationship structures and evidence fields.
- Explicit type definitions for workspace, scan, file-processing, relationship, and operation-plan states.
- An optional local Ollama classifier with loopback-only endpoint validation and import-time disabling.
- Source-level tests for migration, multi-vault persistence, recovery, local Ollama restrictions, import sanitization, sidecar handling, and classifier/edge compatibility.

### Modeled or partially wired — not established as complete features

- Semantic relationship lifecycle and evidence-backed relationship review.
- Persistent scan-session tracking and resumable scan orchestration.
- A dedicated review-task lifecycle beyond the existing classification clarification interface.
- A user-facing operation planner with validation, explicit approval, execution, audit history, and reliable rollback.
- End-to-end provenance presentation for every automated or AI-generated decision.
- Complete audit-event capture for all consequential user and system actions.

The presence of types, fields, migration logic, or tests does not prove that the corresponding end-to-end product workflow is complete.

### Verification still required

- Run the V01.9 test suite and production build; record actual results.
- Exercise migration and recovery against representative real workspace data, not only fixtures.
- Verify that rescans preserve manual decisions and that file identity survives realistic moves and renames.
- Verify browser permissions, offline behavior, storage limits, and recovery across supported environments.
- Test local AI boundaries and confirm that no unintended remote data path exists.
- Inspect every filesystem-changing action before describing it as safe, reversible, or implemented.

### Product commitment

The manifesto describes the product's governing principles and direction. It does not certify implementation completeness. Every capability must earn that status through code inspection, tests, and observable behavior.

---

## STATUS

Version 1.1 reconciles the working manifesto with the V01.9 source audit. It distinguishes implemented foundations, modeled or partially wired capabilities, and remaining product ambitions.

This document is not an implementation specification, a test report, or a security certification.

**Repository status:** Working document. Pending the user's review and approval before publication or inclusion in GitHub.

---

# فارسی

## ۱. ما به یک درخت پوشهٔ دیگر احتیاج نداریم.

فایل‌ها اشیای جداافتاده نیستند. آن‌ها تکه‌هایی از کار، حافظه، پژوهش، تصمیم، فرهنگ و نیت ما هستند.

پوشه به ما می‌گوید چیزی کجا قرار گرفته است؛ اما به‌ندرت توضیح می‌دهد چه معنایی دارد، چرا مهم است، به چه چیزی تعلق دارد و چه ارتباطی با بقیهٔ جهان دیجیتال ما پیدا می‌کند.

**ساختار جهان دیجیتال ما باید از معنا و ارتباط میان محتواها شکل بگیرد، نه فقط از مسیرهایی که فایل‌ها به‌طور اتفاقی در آن‌ها قرار گرفته‌اند.**

## ۲. فایل، مدرک است؛ گراف، زمینه.

فایل فقط یک گره روی صفحه نیست؛ یک منبع اطلاعاتی است. نام، مسیر، فراداده، محتوا، تاریخچه و ارتباطات آن، همگی می‌توانند شواهدی در اختیار ما بگذارند.

گراف مدلی قابل پیمایش از زمینه و ارتباط است: پروژه‌ها، موضوعات، ارجاعات، وابستگی‌ها، نسخه‌ها، منشأها و نزدیکی‌های معنادار.

هر اتصال باید دلیل داشته باشد. هر رابطه باید قابل توضیح باشد. شباهت یک سرنخ است، نه اثبات.

## ۳. هوشمندی باید مسیر استدلالش را نشان دهد.

خودکارسازی بدون منشأ شواهد، چیزی جز حدس‌زدن با یک رابط کاربری نیست.

هر پیشنهاد مهم باید به شواهدی که آن را ایجاد کرده‌اند قابل ردیابی باشد. میزان اطمینان باید عدم قطعیت را نشان دهد، نه اینکه آن را پنهان کند. شواهد متناقض باید قابل مشاهده بمانند.

نسخهٔ ۱.۹ فایل‌گراف ساختارهایی برای منابع شواهد، واقعیت‌های استخراج‌شده، بازنمایی‌های محتوا، تصمیم‌های طبقه‌بندی، میزان اطمینان و شواهد روابط تعریف کرده است. این ساختارها پایهٔ ردیابی‌پذیری را فراهم می‌کنند؛ اما وجود آن‌ها به‌تنهایی ثابت نمی‌کند که تمام پیشنهادها و روابط در رابط کاربری به‌طور کامل به شواهد متصل شده‌اند.

هوش مصنوعی می‌تواند الگوها را پیدا کند، طبقه‌بندی پیشنهاد دهد، ارتباطات را آشکار کند و در تفسیر مجموعه‌های بزرگ اطلاعاتی کمک کند؛ اما مالک حقیقت نمی‌شود.

**سیستم پیشنهاد می‌دهد؛ شواهد پشتیبانی می‌کنند؛ انسان تصمیم می‌گیرد.**

## ۴. قضاوت انسان، دادهٔ قدیمی و دورریختنی نیست.

برچسب‌ها، پیوندها، طبقه‌بندی‌ها، اصلاحات و تصمیم‌های کاربر، دانش انباشته‌شده‌اند.

اسکن مجدد نباید آن‌ها را پاک کند. به‌روزرسانی مدل نباید بی‌سروصدا بر آن‌ها غلبه کند. الگوریتم تازه نباید تصمیم انسانی را مزاحمتی تلقی کند که باید حذف شود.

مدل دادهٔ نسخهٔ ۱.۹ میان اطلاعات برگرفته از منبع، طبقه‌بندی سیستم، پیشنهادهای هوش مصنوعی و تأیید یا اصلاح انسانی تمایز می‌گذارد. همچنین قفل‌ها، نشانگرهای تأیید، تاریخچهٔ طبقه‌بندی و روابط دستی را نگه می‌دارد.

این‌ها پایه‌هایی واقعی هستند؛ نه ادعایی مبنی بر اینکه تمام مسیرهای ممکن برای حل تعارض‌ها کامل شده‌اند.

## ۵. ساختار باید کشف شود، آزموده شود و امکان بازنگری داشته باشد.

هیچ نظام طبقه‌بندی جهان‌شمولی نمی‌تواند کار و زندگی فکری همهٔ انسان‌ها را توصیف کند.

فایل‌گراف هم‌اکنون چند بُعد طبقه‌بندی را جداگانه مدل می‌کند:
- حوزه: فایل‌ها و دارایی‌ها، دانش، وظایف و پروژه‌ها، ابزارها و سامانه‌ها، آرشیو و پشتیبان.
- پارا: پروژه، حوزهٔ مسئولیت، منبع، آرشیو.
- روش انجام کار: ورودی و شفاف‌سازی، اقدام بعدی، انتظار، مرجع، انجام‌شده.
- زمینه‌های تکمیلی: برچسب‌ها، نقش دارایی، ارجاع به پروژه و پیشنهادهای نظام عددی جانی دسیمل.

این ابعاد می‌توانند هم‌زمان وجود داشته باشند. نباید آن‌ها را در یک برچسب واحد ادغام کرد یا با یکدیگر اشتباه گرفت.

سیستم باید کشف و اصلاح ساختار را آسان‌تر کند؛ نه اینکه یک حدس اولیه را به بوروکراسی دائمی تبدیل کند.

## ۶. محلی یعنی واقعاً محلی.

فایل‌های شخصی، آثار حرفه‌ای، ایده‌های ناتمام و آرشیوهای خصوصی، شایستهٔ کنترل و مالکیت واقعی هستند.

نسخهٔ ۱.۹ یک برنامهٔ مرورگری با قابلیت کارکرد بدون اینترنت است که فضای کاری را با پایگاه دادهٔ ایندکس‌شده و در صورت نیاز با ذخیره‌سازی محلی مرورگر نگه می‌دارد. چند فضای کاری، ورود و خروجی پروندهٔ ساخت‌یافته و داده‌های محلی را پشتیبانی می‌کند. اتصال اختیاری به اُلامای محلی در کد به نشانی‌های حلقهٔ محلی محدود شده و پیکربندی واردشده نیز این اتصال را خودکار فعال نمی‌کند.

این‌ها تدابیر واقعی برای معماری محلی‌محور هستند؛ اما تضمین نمی‌کنند که هر اتصال آینده، محیط مرورگر یا گردش کار، به‌طور پیش‌فرض بدون اینترنت باشد.

کاربر باید بداند داده‌هایش کجا هستند، چه چیزی پردازش می‌شود، چه چیزی از دستگاه خارج می‌شود و قرار است چه عملی انجام شود.

## ۷. هیچ عملی بدون برنامه انجام نمی‌شود.

شناخت یک مجموعهٔ فایل و تغییر دادن آن، دو مسئولیت متفاوت هستند.

پیشنهاد مرتب‌سازی، مجوز جابه‌جایی نیست. هشدار دربارهٔ فایل تکراری، مجوز حذف نیست. طبقه‌بندی، فرمانی برای تغییر فایل‌سیستم نیست.

نسخهٔ ۱.۹ ساختارهای داده‌ای لازم برای برنامهٔ عملیات، تأیید، اعتبارسنجی، وضعیت‌های اجرا، تعارض‌ها و راهنمای بازگشت را تعریف کرده است. اما بررسی کد نسخهٔ ۱.۹ وجود یک گردش کار کامل و قابل استفاده برای برنامه‌ریزی و اجرای عملیات را ثابت نمی‌کند. این قابلیت هنوز یک الزام محصول است، نه ویژگی تکمیل‌شده.

هر عملیات مهم باید پیش‌نمایش داده شود، اعتبارسنجی شود و تأیید صریح کاربر را بگیرد. نتیجهٔ آن باید ثبت شود و امکان بازیابی باید پیش از اجرا بررسی شده باشد.

**سیستم می‌تواند جابه‌جایی را آماده کند؛ اما نمی‌تواند اختیار انجام آن را برای خودش فرض کند.**

## ۸. پیچیدگی باید در مدل باشد، نه سر راه کاربر.

یک سیستم قدرتمند مجبور نیست پیچیده به نظر برسد.

رابط کاربری باید زمینهٔ مفید را در زمان مناسب آشکار کند، عدم قطعیت را قابل فهم نگه دارد و بررسی و اصلاح را مستقیم و ساده کند. نباید کاربر را زیر انبوهی از داشبوردها، برچسب‌ها و فعالیت‌های نمایشی دفن کند.

گراف باید به فهم بهتر کمک کند، نه اینکه نمایش ساختگی هوشمندی باشد.

## ۹. تکامل بدون پاک کردن گذشته.

فایل‌گراف سیستمی در حال تکامل است. معماری، داده‌ها و قابلیت‌های آن تغییر خواهند کرد.

نسخهٔ ۱.۹ شامل ساختار نسخه‌دار فضای کاری، مسیر مهاجرت از نسخهٔ ۱ به نسخهٔ ۲، نسخه‌های بازیابی پیش از مهاجرت، نگهداری فیلدهای ناشناختهٔ سطح بالا، ورود و خروجی پروندهٔ ساخت‌یافته و آزمون‌های سازگاری و مهاجرت است.

این آزمون‌ها در کد منبع وجود دارند؛ اما این مانیفست ادعا نمی‌کند که در محیط فعلی با موفقیت اجرا شده‌اند. موفقیت یک آزمون مهاجرت نیز به‌معنای پوشش تمام داده‌های واقعی یا همهٔ حالت‌های خطای مرورگر نیست.

پیشرفت یعنی افزودن قابلیت‌های تازه، در حالی که آنچه درست کار می‌کند و آنچه کاربر به سیستم سپرده است حفظ شود.

تکامل افزایشی، تغییرات برگشت‌پذیر، مهاجرت‌های شفاف و آزمون مداوم سازگاری باید اصل باشند.

کارهای گذشته، داربست‌های دورریختنی نیستند؛ پایهٔ ساخت آینده‌اند.

## ۱۰. بلندپروازی

فایل‌گراف می‌خواهد به نقشه‌ای شخصی و قابل بررسی از کار و دانش دیجیتال تبدیل شود؛ سیستمی که به انسان کمک کند ببیند چه چیزهایی دارد، ارتباط میان آن‌ها را بفهمد، کمبودها را تشخیص دهد و تصمیم بگیرد چه چیزی ارزش توجه دارد.

نه یک مدیر فایل با یک دکمهٔ هوش مصنوعی.

نه یک هوش مصنوعی مبهم که کنترل آرشیو را به دست بگیرد.

**نقشه‌ای زنده از زمینهٔ دیجیتال؛ ساخته‌شده از شواهد، هدایت‌شده با قضاوت انسان و در مالکیت کسی که از آن استفاده می‌کند.**

---

## واقعیت پیاده‌سازی نسخهٔ ۱.۹

این بخش میان آنچه بررسی کد منبع تأیید می‌کند و آنچه هنوز کامل نشده است تمایز می‌گذارد. مبنای آن فایل ممیزی منبع نسخهٔ ۱.۹ است؛ نه اجرای برنامه و نه گزارش آزمون عملی.

### مواردی که در کد بررسی‌شده وجود دارند

- برنامه‌ای مبتنی بر ری‌اکت ۱۹ و تایپ‌اسکریپت که با وایت ساخته شده است.
- گراف فایل با ابعاد طبقه‌بندی، برچسب‌ها، پیوندهای دستی و انواع یال‌های گراف.
- مدل چندفضای‌کاری با ذخیره‌سازی در پایگاه دادهٔ ایندکس‌شده و جایگزین ذخیره‌سازی محلی مرورگر.
- ورود و خروجی پروندهٔ ساخت‌یافته و نسخه‌های بازیابی مهاجرت.
- ساختار نسخه‌دار داده با مهاجرت از نسخهٔ ۱ به نسخهٔ ۲، یکسان‌سازی داده‌ها و نگهداری فیلدهای ناشناختهٔ سطح بالا.
- ساختارهای داده برای شواهد، واقعیت‌های استخراج‌شده، بازنمایی محتوا، تاریخچهٔ طبقه‌بندی، میزان اطمینان، تأیید و وضعیت پردازش.
- ساختارهای روابط معنایی نوع‌دار و فیلدهای شواهد آن‌ها.
- تعریف صریح وضعیت‌های فضای کاری، اسکن، پردازش فایل، رابطه و برنامهٔ عملیات.
- طبقه‌بند اختیاری مبتنی بر اُلامای محلی، همراه با اعتبارسنجی نشانی حلقهٔ محلی و غیرفعال‌سازی اتصال هنگام ورود پیکربندی.
- مجموعه‌آزمون‌هایی در سطح کد برای مهاجرت، ذخیره‌سازی چندفضای‌کاری، بازیابی، محدودیت نشانی اُلاما، پاک‌سازی دادهٔ ورودی، پشتیبان جانبی و سازگاری طبقه‌بند و یال‌های گراف.

### مواردی که مدل‌سازی شده‌اند یا اتصال ناقص دارند؛ نه ویژگی‌های کامل و اثبات‌شده

- چرخهٔ عمر روابط معنایی و بررسی روابط مبتنی بر شواهد.
- ثبت ماندگار نشست‌های اسکن و مدیریت اسکن قابل ادامه.
- چرخهٔ کامل وظایف بازبینی، فراتر از رابط فعلی شفاف‌سازی طبقه‌بندی.
- برنامه‌ریز قابل استفاده برای عملیات فایل، همراه با اعتبارسنجی، تأیید صریح، اجرا، تاریخچهٔ ممیزی و بازگشت قابل اتکا.
- نمایش سرتاسری منشأ شواهد برای تمام تصمیم‌های خودکار یا تولیدشده با هوش مصنوعی.
- ثبت کامل رویدادهای ممیزی برای تمام اقدامات مهم کاربر و سیستم.

وجود نوع‌ها، فیلدها، منطق مهاجرت یا آزمون‌ها، به‌تنهایی اثبات نمی‌کند که گردش کار محصول از ابتدا تا انتها کامل شده است.

### مواردی که هنوز باید راستی‌آزمایی شوند

- اجرای مجموعه‌آزمون و ساخت نسخهٔ نهایی نسخهٔ ۱.۹ و ثبت نتیجهٔ واقعی آن‌ها.
- آزمایش مهاجرت و بازیابی با داده‌های واقعی و نماینده، نه فقط داده‌های نمونه.
- بررسی حفظ تصمیم‌های دستی پس از اسکن مجدد و پایداری هویت فایل در جابه‌جایی‌ها و تغییر نام‌های واقعی.
- بررسی رفتار مجوزهای مرورگر، عملکرد بدون اینترنت، محدودیت فضای ذخیره‌سازی و بازیابی در محیط‌های پشتیبانی‌شده.
- آزمودن مرزهای هوش مصنوعی محلی و اطمینان از نبود مسیر ناخواسته برای ارسال داده به سرویس بیرونی.
- بررسی تک‌تک عملیات تغییردهندهٔ فایل‌سیستم، پیش از توصیف آن‌ها به‌عنوان قابلیت‌هایی امن، برگشت‌پذیر یا پیاده‌سازی‌شده.

### تعهد محصول

مانیفست اصول راهبر و جهت حرکت محصول را تعریف می‌کند؛ نه کامل بودن پیاده‌سازی را. هر قابلیت باید با بررسی کد، آزمون و رفتار قابل مشاهده، شایستگی این عنوان را به دست بیاورد.

---

## وضعیت سند

نسخهٔ ۱.۱ مانیفست اولیه را با یافته‌های ممیزی منبع نسخهٔ ۱.۹ تطبیق می‌دهد. این نسخه میان پایه‌های پیاده‌سازی‌شده، قابلیت‌های مدل‌سازی‌شده یا نیمه‌متصل و بلندپروازی‌های باقی‌ماندهٔ محصول تمایز می‌گذارد.

این سند مشخصات فنی پیاده‌سازی، گزارش آزمون یا گواهی امنیتی نیست.

**وضعیت مخزن:** سند کاری؛ پیش از انتشار یا افزودن به گیت‌هاب، نیازمند بررسی و تأیید کاربر است.
