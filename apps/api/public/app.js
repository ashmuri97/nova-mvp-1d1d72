/* NOVA AI STUDIO — Web client (vanilla JS, no build step) */
'use strict';

const API = {
  token: localStorage.getItem('nova_token') || null,
  async request(path, options = {}) {
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    if (this.token) headers['Authorization'] = `Bearer ${this.token}`;
    const res = await fetch(path, { ...options, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  },
  get(path) { return this.request(path); },
  post(path, body) { return this.request(path, { method: 'POST', body: JSON.stringify(body || {}) }); },
  patch(path, body) { return this.request(path, { method: 'PATCH', body: JSON.stringify(body || {}) }); },
  del(path) { return this.request(path, { method: 'DELETE' }); },
  /** URL with the session token in the query (for download/export links). */
  fileUrl(path) { return `${path}${path.includes('?') ? '&' : '?'}token=${encodeURIComponent(this.token || '')}`; },
};

const I18N = {
  ar: {
    tagline: 'منصة إنجاز ذكية — من الفكرة إلى العمل المكتمل',
    heroLead: 'لا تنتقل بين عشرات الأدوات. اشرح ما تريد، وتتولى NOVA الفهم والتخطيط والتنفيذ والتحقق والتسليم.',
    flow: ['فهم', 'بحث', 'تخطيط', 'إنشاء', 'تنفيذ', 'تحقق', 'تسليم'],
    featuresTitle: 'ماذا تقدم NOVA؟',
    f1t: 'مشاريع بذاكرة مستمرة', f1d: 'سياق مشروعك محفوظ ومنظم وقابل للتعديل — لا تكرر شرح طلبك.',
    f2t: 'توجيه ذكي للنماذج', f2d: 'كل مهمة تُوجَّه لأفضل محرك متاح وفق الجودة والسرعة والتكلفة واللغة.',
    f3t: 'تحليل ملفات حقيقي', f3d: 'ارفع ملفاتك ونصوصها وتُستخدم في الإجابات والتحليل والتخطيط.',
    f4t: 'شفافية التكلفة', f4d: 'كل عملية مسجلة: النموذج، الاستهلاك، التكلفة، ومدة التنفيذ.',
    startNow: 'ابدأ الآن',
    login: 'دخول', register: 'حساب جديد',
    email: 'البريد الإلكتروني', password: 'كلمة المرور', name: 'الاسم',
    logout: 'خروج',
    projects: 'المشاريع', newProject: 'مشروع جديد', quickChat: 'محادثة سريعة', usage: 'الاستخدام',
    account: 'الحساب', accountHint: 'إدارة حسابك: التحقق بخطوتين (TOTP).',
    mfaTitle: 'التحقق بخطوتين (TOTP)', mfaHint: 'طبقة حماية إضافية: رمز من تطبيق المصادقة يُطلب بعد كلمة المرور عند الدخول.',
    mfaOn: 'مفعّل', mfaOff: 'غير مفعّل',
    mfaCode: 'رمز التحقق (6 أرقام)', mfaPassword: 'كلمة المرور',
    mfaEnable: 'تفعيل', mfaDisable: 'إيقاف', mfaVerify: 'تحقق',
    mfaSetupHint: 'أدخل المفتاح السري يدوياً في تطبيق المصادقة (Google Authenticator أو مثله)، ثم أدخل الرمز الحالي للتأكيد.',
    mfaSecretLabel: 'المفتاح السري', mfaOtpauth: 'رابط الإعداد',
    mfaDisableHint: 'إيقاف التحقق يتطلب كلمة المرور ورمزاً حديثاً من تطبيق المصادقة.',
    mfaStepTwo: 'رمز التحقق بخطوتين', mfaLoginHint: 'هذا الحساب مفعّل عليه التحقق بخطوتين. أدخل رمز تطبيق المصادقة لإكمال الدخول.',
    toastMfaOn: 'تم تفعيل التحقق بخطوتين', toastMfaOff: 'تم إيقاف التحقق بخطوتين',
    overview: 'نظرة عامة', chat: 'المحادثة الذكية', files: 'الملفات', memory: 'ذاكرة المشروع', history: 'المحادثات السابقة',
    projectName: 'اسم المشروع', projectDesc: 'وصف مختصر', create: 'إنشاء',
    sendMessage: 'إرسال', thinking: 'جارٍ التفكير والتنفيذ…',
    uploadFile: 'رفع ملف', deleteFile: 'حذف',
    memoryKind: 'النوع', memoryKey: 'المفتاح', memoryValue: 'القيمة', addMemory: 'إضافة إلى الذاكرة',
    kinds: { decision: 'قرار', requirement: 'متطلب', preference: 'تفضيل', fact: 'معلومة', issue: 'مشكلة' },
    noProjects: 'لا توجد مشاريع بعد. أنشئ مشروعك الأول.',
    noMessages: 'ابدأ المحادثة — اكتب طلبك وستُخطط NOVA وتنفذه.',
    planLabel: 'خطة التنفيذ', validationLabel: 'التحقق', taskLabel: 'نوع المهمة', modelLabel: 'النموذج', costLabel: 'التكلفة', latencyLabel: 'الزمن',
    credits: 'الرصيد', calls: 'العمليات', tokens: 'الرموز',
    theme: 'الوضع', lang: 'English',
    toastSaved: 'تم الحفظ', toastError: 'حدث خطأ',
    textExtracted: 'تم استخراج النص', noTextExtracted: 'لم يُستخرج نص (ملف ثنائي)',
    convTitle: 'عنوان', open: 'فتح', back: 'رجوع',
    rename: 'تعديل', archive: 'أرشفة', deleteProject: 'حذف المشروع', confirmDelete: 'هل تريد الحذف نهائياً؟',
    artifacts: 'المخرجات', search: 'بحث المعرفة', searchPlaceholder: 'ابحث في ملفات المشروع وذاكرته…', doSearch: 'بحث',
    saveArtifact: 'حفظ كمخرج', newVersion: 'نسخة جديدة', download: 'تنزيل', version: 'نسخة',
    artifactName: 'اسم المخرج', versionNote: 'وصف التعديل', noArtifacts: 'لا توجد مخرجات بعد. احفظ رداً من المحادثة كمخرج.',
    noSearchResults: 'لا نتائج.', searchInFiles: 'ملف', searchInMemory: 'ذاكرة',
    images: 'الصور', imagePrompt: 'وصف الصورة', generateImage: 'توليد صورة', imageSize: 'الحجم',
    noImages: 'لا توجد صور بعد. اكتب وصفاً وولّد أول صورة.', generatingImage: 'جارٍ توليد الصورة…', view: 'عرض',
    editImage: 'تعديل', editPrompt: 'صف التعديل المطلوب على الصورة…', editingImage: 'جارٍ تعديل الصورة…', applyEdit: 'تطبيق التعديل', cancelEdit: 'إلغاء',
    branding: 'الهوية البصرية', brandName: 'اسم العلامة', brandColors: 'لوحة الألوان', brandColorName: 'اسم اللون',
    addColor: 'إضافة لون', brandFonts: 'الخطوط (مفصولة بفواصل)', brandTone: 'نبرة العلامة',
    brandAssets: 'الأصول (شعارات وصور وأيقونات)', addAsset: 'إضافة أصل', assetFile: 'الملف المرتبط',
    brandKinds: { logo: 'شعار', image: 'صورة', icon: 'أيقونة' }, saveBranding: 'حفظ الهوية',
    brandHint: 'تُغذي هذه الهوية تلقائياً برومبتات توليد الصور في هذا المشروع.',
    decks: 'العروض والإنفوغرافيك', deckTemplates: 'القالب', deckTopic: 'موضوع العرض',
    generateDeck: 'إنشاء العرض', generatingDeck: 'جارٍ إنشاء العرض…', noDecks: 'لا توجد عروض بعد. اختر قالباً واكتب الموضوع وابدأ.',
    deckHint: 'تُولَّد العروض والإنفوغرافيك من قوالب منظمة عبر نموذج المشروع، وتُصدَّر PDF بخط عربي مدمج وبلون الهوية البصرية.',
    code: 'الكود', codeHint: 'نفّذ مقطع جافاسكربت في سياق معزول بلا وصول للنظام أو الشبكة أو الملفات — تنفيذ متزامن فقط، والجولات غير مخزَّنة.', codePlaceholder: '// اكتب الكود هنا…\nconst sum = [1, 2, 3].reduce((a, b) => a + b, 0);\nconsole.log("المجموع:", sum);\nsum * 10',
    runCode: 'تشغيل', runningCode: 'جارٍ التشغيل…', codeOutput: 'المخرجات', codeResult: 'النتيجة', codeError: 'خطأ',
    codeDuration: 'زمن التنفيذ', codeTruncated: 'مخرجات مقتطعة (تجاوزت الحد)', noCodeRun: 'لا توجد نتيجة بعد. اكتب مقطعاً وشغّله.',
    analysis: 'تحليل المستودع', analysisHint: 'تحليل نموذجي لملفات المشروع المرفوعة: ملخص ولغات وملاحظات واقتراحات — اللقطة محدودة بحدود معلنة (عدد الملفات وحجم النص)، والملفات الطويلة تُقتطع بوضوح.', analysisFocus: 'تركيز التحليل (اختياري)',
    analysisPlaceholder: 'مثال: ركّز على الأمان وأخطاء المعالجة', runAnalysis: 'تحليل الآن', runningAnalysis: 'جارٍ التحليل…', noAnalysisYet: 'لا يوجد تحليل بعد. ارفع ملفات المشروع في تبويب «الملفات» ثم شغّل التحليل.',
    analysisSummary: 'الملخص', analysisLanguages: 'اللغات', analysisStack: 'التقنيات', analysisFindings: 'الملاحظات', analysisSuggestions: 'الاقتراحات',
    severityInfo: 'ملاحظة', severityWarning: 'تحذير', severityCritical: 'حرج', analysisNoFindings: 'لا ملاحظات',
    analysisContext: 'سياق التحليل', analysisIncluded: 'ملفات مضمّنة', analysisTruncated: 'ملفات مقتطعة', analysisSkipped: 'ملفات متخطاة', previousAnalyses: 'التحليلات السابقة', analysisView: 'عرض',
    tests: 'توليد الاختبارات', testsHint: 'حالات اختبار يولّدها النموذج وتُنفَّذ فعلياً في ساحة العزل: كل حالة كود مستقل ذاتياً ينسخ المنطق من لقطة الملفات ويؤكد التوقعات — ونتيجة كل حالة صادقة (نجحت/فشلت/خطأ برمجي/مهلة).', testsTarget: 'الملف الهدف', testsWholeRepo: 'كل الملفات (لقطة المستودع)',
    generateTests: 'توليد الاختبارات', generatingTests: 'جارٍ التوليد…', noTestSuite: 'لا توجد حالات بعد. ارفع ملفات المشروع في تبويب «الملفات» ثم ولّد الاختبارات.',
    testsNotes: 'ملاحظات', testsCases: 'الحالات', testsExecution: 'التنفيذ', testsRan: 'حالات منفذة', testsOk: 'نجحت', testsFailed: 'فشلت',
    caseOk: 'نجحت', caseFailed: 'فشلت', caseSyntax: 'خطأ برمجي', caseTimeout: 'انتهت المهلة',
    previousTestSuites: 'الاختبارات السابقة', testsView: 'عرض',
    review: 'وكيل المراجعة', reviewHint: 'مراجعة كود نموذجية بتفويض منظور (عام/أمان/أداء/صيانة) مع حكم صريح — كل ملاحظة تقتبس نصاً من اللقطة والاقتباس يُتحقق منه آلياً: غير الموجود يُعلَّم بوضوح ولا يُوثَّق. جولة واحدة من نموذج، لا زمن وكلات المرحلة 6.',
    reviewTarget: 'الملف الهدف', reviewWholeRepo: 'كل الملفات (لقطة المستودع)', reviewPerspective: 'المنظور',
    perspectiveGeneral: 'عام', perspectiveSecurity: 'الأمان', perspectivePerformance: 'الأداء', perspectiveMaintainability: 'قابلية الصيانة',
    runReview: 'مراجعة الآن', runningReview: 'جارٍ المراجعة…', noReviewYet: 'لا توجد مراجعة بعد. ارفع ملفات المشروع في تبويب «الملفات» ثم شغّل المراجعة.',
    reviewSummary: 'خلاصة المراجعة', reviewFindings: 'الملاحظات', reviewSuggestions: 'الاقتراحات',
    verdictApprove: 'موافقة', verdictRequestChanges: 'طلب تعديلات', verdictComment: 'ملاحظات',
    quoteVerified: 'اقتباس موثَّق', quoteUnverified: 'اقتباس غير موجود في اللقطة — غير موثَّق',
    reviewQuotes: 'الاقتباسات الموثَّقة', previousReviews: 'المراجعات السابقة', reviewView: 'عرض',
    git: 'سجل Git', gitHint: 'لقطات للقطة نصية لملفات المشروع بمعرفات git حقيقية: التصدير ملف ZIP يحوي مستودع .git فعلياً يقرؤه git نفسه. التاريخ خطي على فرع واحد بلا remotes أو push/pull أو فروع/دمج — والاستعادة لا تُنشئ لقطة تلقائياً.',
    gitMessage: 'رسالة اللقطة (حتى 200 حرف)', gitCommit: 'إنشاء لقطة', gitCommitting: 'جارٍ إنشاء اللقطة…',
    gitNoCommits: 'لا توجد لقطات بعد. ارفع ملفات في تبويب «الملفات» ثم أنشئ أول لقطة.',
    gitStatusTitle: 'حالة العمل', gitHead: 'آخر لقطة', gitNoHead: 'لا توجد لقطات — كل الملفات غير مثبتة.',
    gitClean: 'لا تغييرات غير مثبتة — العمل مطابق لآخر لقطة.', gitUncommitted: 'تغييرات غير مثبتة',
    gitAdded: 'جديد', gitModified: 'معدل', gitRemoved: 'محذوف',
    gitDiffTruncated: 'الفرق مقتطع عند الحد الموثق', gitDiffTooLarge: 'الفرق متروك — الملف أكبر من حد الأسطر', gitDiffTooMany: 'الفرق متروك — عدد الملفات المعدلة يتجاوز الحد',
    gitCommitsList: 'اللقطات', gitView: 'عرض', gitRestore: 'استعادة', gitRestoring: 'جارٍ الاستعادة…', gitExport: 'تنزيل مستودع git',
    gitFiles: 'ملفات اللقطة', gitSha: 'المعرف', gitRestoredNote: 'استُعادت ملفات العمل من اللقطة — لم تُنشأ لقطة جديدة تلقائياً.',
    agents: 'الوكلاء', agentsHint: 'وكيل = هدف + قائمة أدوات مسموحة + ميزانيات صارمة (خطوات ورصيد) + بوابة موافقة اختيارية. كل خطوة قرار واحد بنموذج، والأدوات هي خدمات المشروع الحقيقية (تحليل/اختبارات/مراجعة/تشغيل/محادثة) بمحاسبة فعلية. التشغيل متزامن داخل الطلب — لا طابور خلفي ولا إلغاء أثناء التشغيل، والوكيل لا يرى شيئاً خارج مشروعه.',
    agentName: 'اسم الوكيل', agentGoal: 'الهدف (حتى 1000 حرف)', agentTools: 'الأدوات المسموحة', agentMaxSteps: 'حد الخطوات (1-8)', agentMaxCredits: 'حد الرصيد (0-5)', agentApproval: 'يتطلب موافقة قبل التشغيل',
    toolAnalysis: 'تحليل', toolTests: 'اختبارات', toolReview: 'مراجعة', toolCode: 'تشغيل كود', toolChat: 'محادثة',
    createAgent: 'إنشاء وكيل', creatingAgent: 'جارٍ الإنشاء…', noAgents: 'لا يوجد وكلاء بعد. أنشئ أول وكيل من النموذج أعلاه.',
    agentApprovalRequired: 'موافقة مطلوبة', runAgent: 'تشغيل', runningAgent: 'جارٍ التشغيل… (متزامن)',
    agentRuns: 'التشغيلات', viewAgentRuns: 'التشغيلات', runStatusPending: 'بانتظار موافقة', runStatusRunning: 'قيد التشغيل', runStatusCompleted: 'مكتمل', runStatusStopped: 'موقوف (ميزانية)', runStatusFailed: 'فاشل', runStatusRejected: 'مرفوض',
    runSteps: 'الخطوات', runFinal: 'الجواب النهائي', runReason: 'السبب', runCredits: 'الرصيد المنفق', runApprove: 'موافقة وتشغيل', runReject: 'رفض', runView: 'عرض',
    stepOk: 'نجحت', stepFailed: 'فشلت', stepInvalid: 'مرفوضة',
    workflows: 'مسارات العمل', workflowsHint: 'تسلسل خطوات تؤلّفه أنت من أدوات المشروع الحقيقية — بلا أي قرار من النموذج: المدخلات ثابتة عند التعريف، أول فشل يوقف المسار، والميزانية مفروضة (الموقوف ليس مكتملاً). يمكن لخطوة أن تقرأ ملخص خطوة سابقة عبر مرجع من الشكل {{steps.N.summary}} (خطوات سابقة فقط، يُحل عند التشغيل إلى الملخص المسجل المكبّت). التنفيذ متزامن داخل الطلب: لا طابور خلفي ولا إلغاء أثناء التشغيل.',
    workflowName: 'اسم مسار العمل', workflowDescription: 'وصف (اختياري)', workflowSteps: 'خطوات المسار',
    addStep: 'أضف خطوة', removeStep: 'حذف الخطوة', workflowMaxCredits: 'حد الأرصدة', workflowApproval: 'اشتراط موافقة قبل التنفيذ',
    createWorkflow: 'إنشاء مسار العمل', creatingWorkflow: 'جارٍ الإنشاء…', noWorkflows: 'لا مسارات عمل بعد. أضف خطوة واحدة على الأقل من النموذج أعلاه.',
    workflowApprovalRequired: 'موافقة مطلوبة', runWorkflow: 'تشغيل', runningWorkflow: 'جارٍ التشغيل… (متزامن)',
    workflowRuns: 'التشغيلات', viewWorkflowRuns: 'التشغيلات',
    pipingHint: 'يمكن لحقول هذه الخطوة أن تقرأ ملخص خطوة سابقة عبر', stepInputFocus: 'سؤال التركيز (اختياري)', stepInputTarget: 'الملف الهدف (اختياري)', stepInputPerspective: 'المنظور', stepInputCode: 'الشيفرة', stepInputMessage: 'الرسالة',
    triggers: 'المشغِّلات', triggersHint: 'يربط مشغِّلٌ حدثاً داخل المشروع (رفع ملف، إنشاء لقطة، اكتمال تحليل/اختبارات/مراجعة) بمسار عمل، فيعمل المسار تلقائياً عند وقوع الحدث — تنفيذاً متزامناً داخل الطلب الذي سبّب الحدث. لا تبريد ولا تكرار: كل حدث مطابق يطلق تشغيلاً، وكل تشغيل مقيَّد بميزانيته وبوابته (مسار مشترط للموافقة يبقى منتظراً ولن توافق المشغِّلات).',
    triggerWorkflow: 'المسار المستهدف', triggerEvent: 'الحدث', createTrigger: 'إنشاء مشغِّل', creatingTrigger: 'جارٍ الإنشاء…',
    noTriggers: 'لا مشغِّلات بعد. اختر مساراً وحدثاً ثم أنشئ المشغِّل.',
    deleteTrigger: 'حذف المشغِّل',
    eventFileUploaded: 'رفع ملف', eventCommitCreated: 'إنشاء لقطة git', eventAnalysisCompleted: 'اكتمال تحليل', eventTestsCompleted: 'اكتمال اختبارات', eventReviewCompleted: 'اكتمال مراجعة',
    triggeredBy: 'أطلقه',
    schedules: 'الجدولة الزمنية', schedulesHint: 'يربط جدولٌ مساراً بفاصل زمني ثابت، فيطلق المسار تلقائياً عند حلول موعده — تنفيذاً متزامناً داخل نبضة المجرِّح التي تجتاز الجداول المستحقة (مؤقّت داخل عملية الخادم كل دقيقة، أو نقطة /api/scheduler/tick يدوية). لا تعويض عن نوافذ فائتة، والمحاولة الفاشلة تدوَّن ويتقدم الجدول رغمها (محاولة واحدة لكل فاصل). جدولٌ واحد لكل مسار، ومسار مشترط للموافقة يبقى منتظراً — الجدولة لا تستطيع الموافقة. يمكن تعطيل جدولة مؤقتاً دون حذفها: الجدول المعطّل غير مرئي للمجرِّح ولا يتقدم، والنوافذ الفائتة أثناء التعطيل تُفقد بلا تعويض (كانقطاع الخادم)، وبعد التفعيل يُطلق مرة واحدة في أول نبضة إذا حلّ موعده.',
    scheduleWorkflow: 'المسار المستهدف', scheduleInterval: 'الفاصل الزمني', createSchedule: 'إنشاء جدولة', creatingSchedule: 'جارٍ الإنشاء…',
    noSchedules: 'لا جدولة بعد. اختر مساراً وفاصلاً زمنياً ثم أنشئ الجدولة.',
    deleteSchedule: 'حذف الجدولة', disableSchedule: 'تعطيل', enableSchedule: 'تفعيل', schedulePaused: 'معطّلة',
    interval5m: 'كل 5 دقائق', interval15m: 'كل 15 دقيقة', interval30m: 'كل 30 دقيقة', interval1h: 'كل ساعة', interval6h: 'كل 6 ساعات', interval12h: 'كل 12 ساعة', interval1d: 'يومياً',
    scheduleBadge: 'جدولة زمنية', nextRun: 'التشغيل القادم', lastRun: 'آخر تشغيل', neverRun: 'لم يُشغَّل بعد',
    integrations: 'التكاملات', integrationsHint: 'اربط حسابك بمزوّدين خارجيين عبر OAuth 2.0 (تفويض رمز التخويل). المزوّد يُفعَّل فقط عند ضبط مفتاحَيه في بيئة الخادم، والرموز تُخزَّن كما هي افتراضياً مع تشفير ساكن اختياري عند ضبط NOVA_ENCRYPTION_KEY (المرحلة 8)، ولا تحديث تلقائي، وتبادل الرمز يتطلب اتصالاً خارجياً من الخادم — لا اتصال مُفبرَك أبداً. هذه الشريحة طبقة الربط فقط: لا ميزة تستهلك الرموز بعد.',
    authorize: 'تفويض', authorizing: 'جارٍ إنشاء الرابط…', revokeIntegration: 'إلغاء الربط',
    connectedBadge: 'مرتبط', pendingBadge: 'بانتظار التفويض', notConfigured: 'غير مُهيَّأ',
    openAuthorization: 'افتح رابط التفويض لإكمال الربط (الربط يكتمل في الخادم عند عودة المزوّد برمز التفويض)',
    admin: 'الإدارة', adminHint: 'لوحة مديري النظام (أول مستخدم يُسجَّل على قاعدة بيانات فارغة يصبح مديراً). تعرض المستخدمين مع استخدامهم الحي، والتكاليف على مستوى المنصة، والأعطال المسجَّلة (مسارات الوكلاء ومسارات العمل الفاشلة وإشعالات الجدولة الفاشلة)، وحالة المخطط، ومقاييس المراقبة (شريحة 7: عدّادات من الذاكرة وآخر الطلبات وآخر أخطاء الخادم غير المعالجة — تُمحى بإعادة التشغيل). التعديلات: إدارة الأدوار (شريحة 4) مع سجل تدقيق لكل تغيير ولا يمكن تنزيل آخر مدير أبداً، وتعديل الرصيد وتعيين الخطط (شريحة 5): التعديل يستلزم سبباً ولا يمكن أن يجعل الرصيد سالباً، وتعيين خطة يمنح شهرها الأول فوراً ويتجدد آلياً كل 30 يوماً، والنسخ الاحتياطي (شريحة 6): إنشاء واستعادة وحذف مدقَّقة، والاستعادة لقطة كاملة تحل محل كل البيانات.',
    adminUsers: 'المستخدمون', adminErrors: 'الأعطال المسجَّلة', totalUsers: 'المستخدمون', adminsCount: 'المديرون',
    totalProjects: 'المشاريع', platformSpend: 'إجمالي التكلفة (رصيد)', failedRuns: 'مسارات فاشلة', scheduleFailures: 'إشعالات جدولة فاشلة',
    lastActivity: 'آخر نشاط', noErrors: 'لا أعطال مسجَّلة', adminBadge: 'مدير', schemaUpToDate: 'المخطط محدَّث', schemaPending: 'مخططات معلَّقة',
    promoteToAdmin: 'ترقية إلى مدير', demoteToUser: 'تنزيل إلى مستخدم', toastRoleChanged: 'تم تغيير الدور',
    teams: 'الفرق', teamsHint: 'فريق مجموعة مسمّاة من مستخدمي المنصة: مالك واحد (المُنشئ) وأعضاء. مالك المشروع يمكنه مشاركته مع فريق ينتمي إليه مشاركة قراءة فقط: يرى الأعضاء المشروع ومخرجاته وينزّلونها، ولا شيء غير ذلك — المحادثة والتشغيل والتعديل تبقى للمالك. لا دعوات بالبريد: يضيف المالك مستخدماً مسجَّلاً ببريده. الفريق ليس مؤسسة متعددة المستأجرين ولا يملك شيئاً.',
    teamName: 'اسم الفريق', teamNameRequired: 'اسم الفريق مطلوب', teamDescription: 'وصف الفريق (اختياري)', createTeam: 'إنشاء فريق', noTeams: 'لا فرق بعد. أنشئ فريقاً لمشاركة مخرجاتك للقراءة.',
    members: 'الأعضاء', membersCount: 'الأعضاء', sharedCount: 'المشاريع المشتركة', ownerRole: 'مالك', memberRole: 'عضو',
    addMemberPlaceholder: 'بريد مستخدم مسجَّل', addMember: 'إضافة عضو', removeMember: 'إزالة', confirmDeleteTeam: 'حذف الفريق يحذف عضوياته ومشاركاته. متابعة؟',
    creditsNav: 'الرصيد', creditsHint: 'رصيدك الحالي وإجمالي ما مُنح لك وما استُهلك، والخطط المتاحة وسجل حركات الرصيد. الاستهلاك نفسه مسجَّل في صفحة الاستخدام؛ هذا السجل يغطي المنح والتعديلات والتجديدات فقط.',
    currentBalance: 'الرصيد الحالي', lifetimeGranted: 'إجمالي المنح', lifetimeSpent: 'إجمالي الاستهلاك', currentPlan: 'الخطة الحالية',
    plans: 'الخطط', planName: 'الخطة', monthlyCredits: 'رصيد شهري', priceLabel: 'السعر', plansHint: 'لا توجد معالجة مدفوعات في المنصة: السعر عرضي فقط، والخطة يعيّنها مدير وتتجدد آلياً كل 30 يوماً بمنحة رصيد.',
    creditEvents: 'سجل الرصيد', noCreditEvents: 'لا توجد حركات بعد', eventKind: 'النوع', deltaLabel: 'التغيير', reasonLabel: 'السبب', dateLabel: 'التاريخ',
    creditKindAdjustment: 'تعديل إداري', creditKindPlan: 'منحة خطة', creditKindRenewal: 'تجديد خطة',
    planLabel: 'الخطة', adjustCredits: 'تعديل الرصيد', adjustAmount: 'المقدار (قد يكون سالباً)', invalidAmount: 'مقدار غير صالح',
    toastCreditsAdjusted: 'تم تعديل الرصيد', toastPlanChanged: 'تم تغيير الخطة', assignPlan: 'تعيين خطة', cancelPlan: 'إلغاء الخطة',
    backups: 'النسخ الاحتياطي', backupsHint: 'نسخة احتياطية هي ملف يضم كل جدول في قاعدة البيانات، على القرص نفسه (لا نسخ خارجي)، مشفَّر اختيارياً عند ضبط NOVA_ENCRYPTION_KEY (المرحلة 8). الاستعادة لقطة كاملة بمعاملة واحدة، وليست دمجاً؛ قد تُخرجك جلسة أقدم من النسخة.', createBackup: 'إنشاء نسخة الآن', noBackups: 'لا نسخ احتياطية بعد',
    backupKindManual: 'يدوية', backupKindScheduled: 'مجدولة', backupStatusCompleted: 'مكتملة', backupStatusFailed: 'فاشلة',
    tablesLabel: 'الجداول', rowsLabel: 'الصفوف', sizeLabel: 'الحجم',
    restoreBackup: 'استعادة', confirmRestore: 'استعادة هذه النسخة؟ ستحل محل كل البيانات الحالية (أعمدة الإدارة قد تُسجَّل خروجك إن كانت جلستك أحدث من النسخة).', toastBackupRestored: 'تمت الاستعادة',
    deleteBackup: 'حذف', confirmDeleteBackup: 'حذف هذه النسخة الاحتياطية وملفها من القرص؟', toastBackupDeleted: 'تم حذف النسخة', toastBackupCreated: 'تم إنشاء النسخة', toastBackupFailed: 'فشل إنشاء النسخة',
    observability: 'المراقبة', observabilityHint: 'مقاييس حية من ذاكرة العملية فقط: عدّادات الطلبات حسب فئة الحالة، ومدة التشغيل، والذاكرة، وآخر 200 طلب، وآخر 50 خطأ خادم غير معالج. تُمحى كلها بإعادة تشغيل الخادم، ولا توجد تصديرة خارجية ولا نسبة طلب إلى مستخدم.',
    uptimeLabel: 'مدة التشغيل', totalRequests: 'إجمالي الطلبات', inFlightLabel: 'طلبات جارية', memoryUsage: 'الذاكرة (RSS)',
    recentRequests: 'أحدث الطلبات', noRecentRequests: 'لا طلبات بعد', serverErrorsLabel: 'أخطاء الخادم غير المعالجة', noServerErrors: 'لا أخطاء خادم غير معالجة',
    methodLabel: 'الطريقة', pathLabel: 'المسار', statusLabel: 'الحالة', durationLabel: 'المدة (مللي ثانية)',
    sharedProjects: 'المشاريع المشتركة', noSharedProjects: 'لا مشاريع مشتركة مع هذا الفريق.', projectOwner: 'المالك',
    viewShared: 'عرض', unshare: 'إلغاء المشاركة', shareProject: 'شارك مشروعك', shareBtn: 'مشاركة', shareHint: 'المشاركة قراءة فقط، وتتطلب أن تكون مالك المشروع وعضواً في الفريق.',
    readOnlyBadge: 'قراءة فقط', status: 'الحالة',
    downloadPdf: 'تنزيل PDF', deckSections: 'أقسام', deckFailed: 'تعذّر مطابعة مخرجات النموذج للقالب — تحقق من إعداد مزود النموذج ثم أعد المحاولة.',
  },
  en: {
    tagline: 'An intelligent completion platform — from idea to finished work',
    heroLead: 'Stop juggling dozens of tools. Describe what you want; NOVA understands, plans, executes, validates and delivers.',
    flow: ['Understand', 'Research', 'Plan', 'Create', 'Execute', 'Validate', 'Deliver'],
    featuresTitle: 'What does NOVA offer?',
    f1t: 'Projects with persistent memory', f1d: 'Your project context is stored, structured and editable — never re-explain yourself.',
    f2t: 'Smart model routing', f2d: 'Every task is routed to the best available engine by quality, speed, cost and language.',
    f3t: 'Real file analysis', f3d: 'Upload files and their content is used for answers, analysis and planning.',
    f4t: 'Cost transparency', f4d: 'Every operation is logged: model, usage, cost and execution time.',
    startNow: 'Get started',
    login: 'Sign in', register: 'Create account',
    email: 'Email', password: 'Password', name: 'Name',
    logout: 'Sign out',
    projects: 'Projects', newProject: 'New project', quickChat: 'Quick chat', usage: 'Usage',
    account: 'Account', accountHint: 'Manage your account: two-factor authentication (TOTP).',
    mfaTitle: 'Two-factor authentication (TOTP)', mfaHint: 'An extra layer: a code from your authenticator app is required after the password at login.',
    mfaOn: 'Enabled', mfaOff: 'Disabled',
    mfaCode: 'Verification code (6 digits)', mfaPassword: 'Password',
    mfaEnable: 'Enable', mfaDisable: 'Disable', mfaVerify: 'Verify',
    mfaSetupHint: 'Enter the secret key manually in your authenticator app (Google Authenticator or similar), then enter the current code to confirm.',
    mfaSecretLabel: 'Secret key', mfaOtpauth: 'Setup link',
    mfaDisableHint: 'Disabling requires your password and a fresh code from your authenticator app.',
    mfaStepTwo: 'Two-factor verification', mfaLoginHint: 'This account has two-factor authentication. Enter the code from your authenticator app to finish signing in.',
    toastMfaOn: 'Two-factor authentication enabled', toastMfaOff: 'Two-factor authentication disabled',
    overview: 'Overview', chat: 'AI Chat', files: 'Files', memory: 'Project memory', history: 'Conversations',
    projectName: 'Project name', projectDesc: 'Short description', create: 'Create',
    sendMessage: 'Send', thinking: 'Thinking and executing…',
    uploadFile: 'Upload file', deleteFile: 'Delete',
    memoryKind: 'Kind', memoryKey: 'Key', memoryValue: 'Value', addMemory: 'Add to memory',
    kinds: { decision: 'Decision', requirement: 'Requirement', preference: 'Preference', fact: 'Fact', issue: 'Issue' },
    noProjects: 'No projects yet. Create your first one.',
    noMessages: 'Start the conversation — write your request and NOVA will plan and execute it.',
    planLabel: 'Execution plan', validationLabel: 'Validation', taskLabel: 'Task kind', modelLabel: 'Model', costLabel: 'Cost', latencyLabel: 'Latency',
    credits: 'Credits', calls: 'Calls', tokens: 'Tokens',
    theme: 'Theme', lang: 'العربية',
    toastSaved: 'Saved', toastError: 'An error occurred',
    textExtracted: 'Text extracted', noTextExtracted: 'No text extracted (binary file)',
    convTitle: 'Title', open: 'Open', back: 'Back',
    rename: 'Edit', archive: 'Archive', deleteProject: 'Delete project', confirmDelete: 'Delete permanently?',
    artifacts: 'Artifacts', search: 'Knowledge search', searchPlaceholder: 'Search project files and memory…', doSearch: 'Search',
    saveArtifact: 'Save as artifact', newVersion: 'New version', download: 'Download', version: 'v',
    artifactName: 'Artifact name', versionNote: 'Change note', noArtifacts: 'No artifacts yet. Save a chat reply as an artifact.',
    noSearchResults: 'No results.', searchInFiles: 'file', searchInMemory: 'memory',
    images: 'Images', imagePrompt: 'Image prompt', generateImage: 'Generate image', imageSize: 'Size',
    noImages: 'No images yet. Describe one and generate the first.', generatingImage: 'Generating image…', view: 'View',
    editImage: 'Edit', editPrompt: 'Describe the edit you want…', editingImage: 'Editing image…', applyEdit: 'Apply edit', cancelEdit: 'Cancel',
    branding: 'Branding', brandName: 'Brand name', brandColors: 'Color palette', brandColorName: 'Color name',
    addColor: 'Add color', brandFonts: 'Fonts (comma-separated)', brandTone: 'Brand tone',
    brandAssets: 'Assets (logos, images, icons)', addAsset: 'Add asset', assetFile: 'Linked file',
    brandKinds: { logo: 'Logo', image: 'Image', icon: 'Icon' }, saveBranding: 'Save branding',
    brandHint: 'This kit automatically feeds image generation prompts in this project.',
    decks: 'Decks & infographics', deckTemplates: 'Template', deckTopic: 'Deck topic',
    generateDeck: 'Create deck', generatingDeck: 'Creating the deck…', noDecks: 'No decks yet. Pick a template, write a topic and start.',
    deckHint: 'Decks and infographics are generated from structured templates via the project model, exported as PDF with an embedded Arabic font and your branding palette.',
    code: 'Code', codeHint: 'Run a JavaScript snippet in an isolated context with no system, network or file access — synchronous execution only; runs are not stored.', codePlaceholder: '// Write code here…\nconst sum = [1, 2, 3].reduce((a, b) => a + b, 0);\nconsole.log("sum:", sum);\nsum * 10',
    runCode: 'Run', runningCode: 'Running…', codeOutput: 'Output', codeResult: 'Result', codeError: 'Error',
    codeDuration: 'Duration', codeTruncated: 'Output truncated (exceeded the cap)', noCodeRun: 'No result yet. Write a snippet and run it.',
    analysis: 'Repository analysis', analysisHint: 'Model-driven analysis of the project\u2019s uploaded files: summary, languages, findings and suggestions — the snapshot is capped by documented limits (file count and text size), long files are explicitly truncated.', analysisFocus: 'Analysis focus (optional)',
    analysisPlaceholder: 'e.g. focus on security and input handling', runAnalysis: 'Analyze', runningAnalysis: 'Analyzing…', noAnalysisYet: 'No analysis yet. Upload project files in the Files tab, then run the analysis.',
    analysisSummary: 'Summary', analysisLanguages: 'Languages', analysisStack: 'Stack', analysisFindings: 'Findings', analysisSuggestions: 'Suggestions',
    severityInfo: 'info', severityWarning: 'warning', severityCritical: 'critical', analysisNoFindings: 'No findings',
    analysisContext: 'Analysis context', analysisIncluded: 'files included', analysisTruncated: 'files truncated', analysisSkipped: 'files skipped', previousAnalyses: 'Previous analyses', analysisView: 'View',
    tests: 'Test generation', testsHint: 'Model-written test cases that actually run in the sandbox: every case is a self-contained snippet inlining the logic from the file snapshot and asserting expectations — with an honest per-case outcome (ok / failed / broken / timeout).', testsTarget: 'Target file', testsWholeRepo: 'All files (repository snapshot)',
    generateTests: 'Generate tests', generatingTests: 'Generating…', noTestSuite: 'No cases yet. Upload project files in the Files tab, then generate tests.',
    testsNotes: 'Notes', testsCases: 'Cases', testsExecution: 'Execution', testsRan: 'cases run', testsOk: 'ok', testsFailed: 'failed',
    caseOk: 'ok', caseFailed: 'failed', caseSyntax: 'broken code', caseTimeout: 'timed out',
    previousTestSuites: 'Previous test suites', testsView: 'View',
    review: 'Review agent', reviewHint: 'A model-driven code review with an explicit perspective mandate (general/security/performance/maintainability) and a clear verdict — every finding must quote the snapshot verbatim and the quote is verified mechanically: a missing citation is flagged, never trusted. One model pass, not the Phase 6 agent runtime.',
    reviewTarget: 'Target file', reviewWholeRepo: 'All files (repository snapshot)', reviewPerspective: 'Perspective',
    perspectiveGeneral: 'General', perspectiveSecurity: 'Security', perspectivePerformance: 'Performance', perspectiveMaintainability: 'Maintainability',
    runReview: 'Review', runningReview: 'Reviewing…', noReviewYet: 'No review yet. Upload project files in the Files tab, then run the review.',
    reviewSummary: 'Review summary', reviewFindings: 'Findings', reviewSuggestions: 'Suggestions',
    verdictApprove: 'approve', verdictRequestChanges: 'request changes', verdictComment: 'comment',
    quoteVerified: 'verified quote', quoteUnverified: 'quote not found in the snapshot — unverified',
    reviewQuotes: 'Verified quotes', previousReviews: 'Previous reviews', reviewView: 'View',
    git: 'Git history', gitHint: 'Snapshots of your project files\' extracted text with real git hashes: the export is a ZIP containing an actual .git repository git itself can read. Linear history on a single branch — no remotes, no push/pull, no branches/merges — and restore does not auto-commit.',
    gitMessage: 'Commit message (up to 200 characters)', gitCommit: 'Commit snapshot', gitCommitting: 'Committing…',
    gitNoCommits: 'No commits yet. Upload files in the Files tab, then create the first commit.',
    gitStatusTitle: 'Working changes', gitHead: 'HEAD', gitNoHead: 'No commits yet — every file is uncommitted.',
    gitClean: 'No uncommitted changes — the working files match the latest commit.', gitUncommitted: 'Uncommitted changes',
    gitAdded: 'added', gitModified: 'modified', gitRemoved: 'removed',
    gitDiffTruncated: 'diff truncated at the documented cap', gitDiffTooLarge: 'diff skipped — file exceeds the line cap', gitDiffTooMany: 'diff skipped — too many modified files',
    gitCommitsList: 'Commits', gitView: 'View', gitRestore: 'Restore', gitRestoring: 'Restoring…', gitExport: 'Download git repository',
    gitFiles: 'Commit files', gitSha: 'SHA', gitRestoredNote: 'Working files restored from the commit — no new commit was created automatically.',
    agents: 'Agents', agentsHint: 'An agent = goal + allowed tools + hard budgets (steps and credits) + an optional approval gate. Each step is one model decision, the tools are the project\'s real services (analysis/tests/review/code/chat) with real accounting. Runs execute synchronously within the request — no background queue, no mid-run cancel — and the agent sees nothing outside its project.',
    agentName: 'Agent name', agentGoal: 'Goal (up to 1000 characters)', agentTools: 'Allowed tools', agentMaxSteps: 'Step cap (1-8)', agentMaxCredits: 'Credit cap (0-5)', agentApproval: 'Require approval before running',
    toolAnalysis: 'analysis', toolTests: 'tests', toolReview: 'review', toolCode: 'code run', toolChat: 'chat',
    createAgent: 'Create agent', creatingAgent: 'Creating…', noAgents: 'No agents yet. Create the first one with the form above.',
    agentApprovalRequired: 'approval required', runAgent: 'Run', runningAgent: 'Running… (synchronous)',
    agentRuns: 'Runs', viewAgentRuns: 'Runs', runStatusPending: 'pending approval', runStatusRunning: 'running', runStatusCompleted: 'completed', runStatusStopped: 'stopped (budget)', runStatusFailed: 'failed', runStatusRejected: 'rejected',
    runSteps: 'Steps', runFinal: 'Final answer', runReason: 'Reason', runCredits: 'Credits spent', runApprove: 'Approve & run', runReject: 'Reject', runView: 'View',
    stepOk: 'ok', stepFailed: 'failed', stepInvalid: 'invalid',
    workflows: 'Workflows', workflowsHint: 'A sequence of steps YOU author from the project\'s real tools — the model decides nothing: inputs are fixed at definition time, the first failure stops the pipeline, and the budget is enforced (stopped is never completed). A step may read an EARLIER step\'s recorded summary with a {{steps.N.summary}} reference (backward only, resolved at run time to the capped recorded summary). Execution is synchronous within the request: no background queue, no mid-run cancel.',
    workflowName: 'Workflow name', workflowDescription: 'Description (optional)', workflowSteps: 'Workflow steps',
    addStep: 'Add step', removeStep: 'Remove step', workflowMaxCredits: 'Credit cap', workflowApproval: 'Require approval before running',
    createWorkflow: 'Create workflow', creatingWorkflow: 'Creating…', noWorkflows: 'No workflows yet. Add at least one step in the form above.',
    workflowApprovalRequired: 'approval required', runWorkflow: 'Run', runningWorkflow: 'Running… (synchronous)',
    workflowRuns: 'Runs', viewWorkflowRuns: 'Runs',
    pipingHint: 'This step\'s text fields may read an earlier step\'s recorded summary with', stepInputFocus: 'Focus question (optional)', stepInputTarget: 'Target file (optional)', stepInputPerspective: 'Perspective', stepInputCode: 'Code', stepInputMessage: 'Message',
    triggers: 'Triggers', triggersHint: 'A trigger binds an in-project event (file upload, git commit, analysis/tests/review completion) to a workflow, and the workflow runs automatically when the event happens — synchronously inside the request that caused it. No cooldown or dedup: every matching event fires a run, each bounded by its budget and its gate (a gated workflow stays pending_approval — triggers cannot approve).',
    triggerWorkflow: 'Target workflow', triggerEvent: 'Event', createTrigger: 'Create trigger', creatingTrigger: 'Creating…',
    noTriggers: 'No triggers yet. Pick a workflow and an event, then create the trigger.',
    deleteTrigger: 'Delete trigger',
    eventFileUploaded: 'file uploaded', eventCommitCreated: 'git commit created', eventAnalysisCompleted: 'analysis completed', eventTestsCompleted: 'tests completed', eventReviewCompleted: 'review completed',
    triggeredBy: 'fired by',
    schedules: 'Schedules', schedulesHint: 'A schedule binds a workflow to a fixed interval and the workflow runs automatically when its time comes — synchronously inside the sweep that finds it due (an in-process 1-minute server timer, or the manual /api/scheduler/tick). No catch-up for missed windows, and a failed attempt is audited while the schedule still advances (one attempt per interval). One schedule per workflow; a gated workflow stays pending_approval — schedules cannot approve. A schedule can be suspended without deleting it: a disabled schedule is invisible to the sweep and never advances, windows missed while disabled are lost with no catch-up (exactly like server downtime), and after re-enabling it fires once at the first tick when due.',
    scheduleWorkflow: 'Target workflow', scheduleInterval: 'Interval', createSchedule: 'Create schedule', creatingSchedule: 'Creating…',
    noSchedules: 'No schedules yet. Pick a workflow and an interval, then create the schedule.',
    deleteSchedule: 'Delete schedule', disableSchedule: 'Disable', enableSchedule: 'Enable', schedulePaused: 'paused',
    interval5m: 'every 5 minutes', interval15m: 'every 15 minutes', interval30m: 'every 30 minutes', interval1h: 'hourly', interval6h: 'every 6 hours', interval12h: 'every 12 hours', interval1d: 'daily',
    scheduleBadge: 'schedule', nextRun: 'next run', lastRun: 'last run', neverRun: 'never ran yet',
    integrations: 'Integrations', integrationsHint: 'Connect your account to external providers over OAuth 2.0 (authorization code). A provider is enabled only when both of its server env keys are set, tokens are stored as-is by default with opt-in encryption at rest when NOVA_ENCRYPTION_KEY is set (Phase 8), no auto refresh, and the token exchange needs outbound internet from the server — a connection is never fabricated. This tranche is the connection layer only: no feature consumes the tokens yet.',
    authorize: 'Authorize', authorizing: 'Building the link…', revokeIntegration: 'Revoke',
    connectedBadge: 'connected', pendingBadge: 'pending authorization', notConfigured: 'not configured',
    openAuthorization: 'Open the authorization link to finish connecting (the connection completes server-side when the provider redirects back with the code)',
    admin: 'Admin', adminHint: 'The administrators console (the first user registered on an empty database bootstraps as admin). It shows users with their live usage, platform-wide costs, the recorded failures (failed agent runs, failed workflow runs and failed schedule fires), the schema state, and the observability metrics (tranche 7: in-memory counters, recent requests and unhandled server errors — wiped by a restart). Its mutations: role management (tranche 4, every change audited, the last administrator can never be demoted) plus credit adjustment and plan assignment (tranche 5) — an adjustment requires a reason and can never leave a negative balance, and assigning a plan grants its first month immediately and renews every 30 days — and backups (tranche 6): audited create, restore and delete, where restore is an exact snapshot that replaces all data.',
    adminUsers: 'Users', adminErrors: 'Recorded failures', totalUsers: 'Users', adminsCount: 'Admins',
    totalProjects: 'Projects', platformSpend: 'Total spend (credits)', failedRuns: 'Failed runs', scheduleFailures: 'Failed schedule fires',
    lastActivity: 'Last activity', noErrors: 'No recorded failures', adminBadge: 'admin', schemaUpToDate: 'Schema up to date', schemaPending: 'Pending migrations',
    promoteToAdmin: 'Promote to admin', demoteToUser: 'Demote to user', toastRoleChanged: 'Role changed',
    teams: 'Teams', teamsHint: 'A team is a named group of platform users: one owner (the creator) and members. A project owner can share a project with a team they belong to READ-ONLY: members see the project and its artifacts and can download them — nothing more; chat, runs and edits stay with the owner. No email invitations: the owner adds an already-registered user by email. A team is not a multi-tenant organization and owns nothing.',
    teamName: 'Team name', teamNameRequired: 'Team name is required', teamDescription: 'Description (optional)', createTeam: 'Create team', noTeams: 'No teams yet. Create one to share your outputs read-only.',
    members: 'Members', membersCount: 'Members', sharedCount: 'Shared projects', ownerRole: 'owner', memberRole: 'member',
    addMemberPlaceholder: 'A registered user\'s email', addMember: 'Add member', removeMember: 'Remove', confirmDeleteTeam: 'Deleting the team deletes its memberships and shares. Continue?',
    creditsNav: 'Credits', creditsHint: 'Your current balance, lifetime grants and spend, the available plans and your credit ledger. Spend itself lives on the usage page; this ledger covers grants, adjustments and renewals only.',
    currentBalance: 'Current balance', lifetimeGranted: 'Lifetime granted', lifetimeSpent: 'Lifetime spent', currentPlan: 'Current plan',
    plans: 'Plans', planName: 'Plan', monthlyCredits: 'Monthly credits', priceLabel: 'Price', plansHint: 'There is no payment processing: the price is display-only, an admin assigns the plan, and it renews automatically every 30 days with a credit grant.',
    creditEvents: 'Credit ledger', noCreditEvents: 'No ledger entries yet', eventKind: 'Kind', deltaLabel: 'Delta', reasonLabel: 'Reason', dateLabel: 'Date',
    creditKindAdjustment: 'Admin adjustment', creditKindPlan: 'Plan grant', creditKindRenewal: 'Plan renewal',
    planLabel: 'Plan', adjustCredits: 'Adjust credits', adjustAmount: 'Amount (may be negative)', invalidAmount: 'Invalid amount',
    toastCreditsAdjusted: 'Credits adjusted', toastPlanChanged: 'Plan changed', assignPlan: 'Assign plan', cancelPlan: 'Cancel plan',
    backups: 'Backups', backupsHint: 'A backup is a file holding every database table, on the same disk (no off-site copies), encrypted at rest opt-in when NOVA_ENCRYPTION_KEY is set (Phase 8). Restore is an exact snapshot in one transaction, not a merge; an older backup may log you out if your session is newer than it.', createBackup: 'Create backup now', noBackups: 'No backups yet',
    backupKindManual: 'manual', backupKindScheduled: 'scheduled', backupStatusCompleted: 'completed', backupStatusFailed: 'failed',
    tablesLabel: 'Tables', rowsLabel: 'Rows', sizeLabel: 'Size',
    restoreBackup: 'Restore', confirmRestore: 'Restore this backup? It replaces ALL current data (you may be logged out if your session is newer than the snapshot).', toastBackupRestored: 'Backup restored',
    deleteBackup: 'Delete', confirmDeleteBackup: 'Delete this backup and its file from disk?', toastBackupDeleted: 'Backup deleted', toastBackupCreated: 'Backup created', toastBackupFailed: 'Backup creation failed',
    observability: 'Observability', observabilityHint: 'Live metrics from process memory only: request counters by status class, uptime, memory, the last 200 requests and the last 50 unhandled server errors. A restart wipes everything; there is no external export and no per-user attribution.',
    uptimeLabel: 'Uptime', totalRequests: 'Total requests', inFlightLabel: 'In-flight', memoryUsage: 'Memory (RSS)',
    recentRequests: 'Recent requests', noRecentRequests: 'No requests yet', serverErrorsLabel: 'Unhandled server errors', noServerErrors: 'No unhandled server errors',
    methodLabel: 'Method', pathLabel: 'Path', statusLabel: 'Status', durationLabel: 'Duration (ms)',
    sharedProjects: 'Shared projects', noSharedProjects: 'No projects shared with this team.', projectOwner: 'Owner',
    viewShared: 'View', unshare: 'Unshare', shareProject: 'Share your project', shareBtn: 'Share', shareHint: 'Sharing is read-only and requires owning the project and belonging to the team.',
    readOnlyBadge: 'read-only', status: 'Status',
    downloadPdf: 'Download PDF', deckSections: 'sections', deckFailed: 'The model output did not match the template — check the model provider setup and retry.',
  },
};

const state = {
  lang: localStorage.getItem('nova_lang') || 'ar',
  theme: localStorage.getItem('nova_theme') || 'dark',
  user: null,
  projects: [],
  project: null,
  tab: 'chat',
  nav: 'overview',
  lastAuthorizationUrl: '',
  images: [],
  editingImageId: null,
  branding: null,
  decks: [],
  deckTemplates: [],
  codeRun: null,
  codeInput: '',
  analysisResult: null,
  analysisFocus: '',
  analyses: [],
  testgenResult: null,
  testSuites: [],
  reviewResult: null,
  reviews: [],
  gitStatus: null,
  gitMessage: '',
  commits: [],
  commitDetail: null,
  agents: [],
  agentRuns: [],
  agentRunDetail: null,
  workflows: [],
  workflowRuns: [],
  workflowRunDetail: null,
  workflowDraft: { name: '', description: '', maxCredits: 1, requireApproval: false, steps: [] },
  triggers: [],
  triggerDraft: { workflowId: '', event: 'file_uploaded' },
  schedules: [],
  scheduleDraft: { workflowId: '', intervalMinutes: 60 },
  messages: [],
  conversationId: null,
  conversations: [],
  memory: [],
  files: [],
  models: [],
  artifacts: [],
  searchResults: null,
  teamId: null,
  sharedProjectId: null,
};

const t = (key) => (I18N[state.lang] && I18N[state.lang][key]) || I18N.ar[key] || key;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  setTimeout(() => el.classList.add('hidden'), 2600);
}

function applyLangTheme() {
  document.body.dataset.theme = state.theme;
  document.documentElement.lang = state.lang;
  document.documentElement.dir = state.lang === 'ar' ? 'rtl' : 'ltr';
}

function setLang(lang) { state.lang = lang; localStorage.setItem('nova_lang', lang); applyLangTheme(); render(); }
function setTheme(theme) { state.theme = theme; localStorage.setItem('nova_theme', theme); applyLangTheme(); render(); }

/* ---------- views ---------- */

function topbarHtml() {
  return `
  <header class="topbar">
    <div class="brand"><div class="logo">N</div> NOVA AI STUDIO</div>
    <div class="topbar-actions">
      ${state.user ? `<span class="badge">${esc(state.user.credits.toFixed(1))} ${t('credits')}</span>` : ''}
      <button class="btn btn-sm" id="lang-btn">${t('lang')}</button>
      <button class="btn btn-sm" id="theme-btn">${state.theme === 'dark' ? '☀️' : '🌙'}</button>
      ${state.user ? `<button class="btn btn-sm" id="logout-btn">${t('logout')}</button>` : ''}
    </div>
  </header>`;
}

function landingHtml() {
  return `
  ${topbarHtml()}
  <div class="container">
    <section class="hero">
      <h1>NOVA AI STUDIO<br /><em>${t('tagline')}</em></h1>
      <p class="lead">${t('heroLead')}</p>
      <div class="flow">${t('flow').map((s) => `<span>${s}</span>`).join('<b>→</b>')}</div>
      <button class="btn btn-primary" id="start-btn">${t('startNow')}</button>
    </section>
    <section class="features">
      <h2>${t('featuresTitle')}</h2>
      <div class="grid grid-2">
        <div class="card"><h3>${t('f1t')}</h3><p style="color:var(--text-muted)">${t('f1d')}</p></div>
        <div class="card"><h3>${t('f2t')}</h3><p style="color:var(--text-muted)">${t('f2d')}</p></div>
        <div class="card"><h3>${t('f3t')}</h3><p style="color:var(--text-muted)">${t('f3d')}</p></div>
        <div class="card"><h3>${t('f4t')}</h3><p style="color:var(--text-muted)">${t('f4d')}</p></div>
      </div>
    </section>
  </div>`;
}

function authHtml(mode) {
  const mfa = mode === 'mfa';
  return `
  ${topbarHtml()}
  <div class="auth-wrap">
    <div class="card">
      ${mfa ? `<h3 style="margin-bottom:4px">${t('mfaStepTwo')}</h3>
      <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-bottom:12px">${t('mfaLoginHint')}</div>` : `
      <div class="auth-tabs">
        <button data-mode="login" class="${mode === 'login' ? 'active' : ''}">${t('login')}</button>
        <button data-mode="register" class="${mode === 'register' ? 'active' : ''}">${t('register')}</button>
      </div>`}
      <form id="auth-form">
        ${mfa ? '' : mode === 'register' ? `<label class="field"><span>${t('name')}</span><input class="input" name="name" required /></label>` : ''}
        ${mfa ? `<label class="field"><span>${t('mfaCode')}</span><input class="input" name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required autofocus /></label>` : `
        <label class="field"><span>${t('email')}</span><input class="input" name="email" type="email" required /></label>
        <label class="field"><span>${t('password')}</span><input class="input" name="password" type="password" minlength="8" required /></label>`}
        <button class="btn btn-primary" style="width:100%" type="submit">${mfa ? t('mfaVerify') : mode === 'login' ? t('login') : t('register')}</button>
        <div class="error-text hidden" id="auth-error"></div>
        ${mfa ? `<button type="button" class="btn btn-sm" id="mfa-back" style="width:100%;margin-top:8px">${t('back')}</button>` : ''}
      </form>
    </div>
  </div>`;
}

async function appHtml() {
  const tabs = ['chat', 'images', 'branding', 'decks', 'code', 'analysis', 'tests', 'review', 'git', 'agents', 'workflows', 'files', 'memory', 'artifacts', 'history', 'usage'];
  const p = state.project;
  return `
  ${topbarHtml()}
  <div class="app-layout">
    <nav class="sidebar">
      <button class="nav-item ${!p ? 'active' : ''}" data-nav="overview">${t('overview')}</button>
      <button class="nav-item" data-nav="quick">${t('quickChat')}</button>
      <button class="nav-item" data-nav="usage">${t('usage')}</button>
      <button class="nav-item" data-nav="credits">${t('creditsNav')}</button>
      <button class="nav-item" data-nav="account">${t('account')}</button>
      <button class="nav-item" data-nav="integrations">${t('integrations')}</button>
      <button class="nav-item" data-nav="teams">${t('teams')}</button>
      ${state.user && state.user.role === 'admin' ? `<button class="nav-item" data-nav="admin">${t('admin')}</button>` : ''}
      <div class="section-title">${t('projects')}</div>
      ${state.projects.map((pr) => `
        <button class="nav-item ${p && p.id === pr.id ? 'active' : ''}" data-project="${pr.id}">${esc(pr.name)}</button>`).join('')}
      <button class="btn btn-sm new-project" id="new-project-btn">＋ ${t('newProject')}</button>
    </nav>
    <main class="main" id="main-area">
      ${p ? `
        <div class="workspace-tabs">
          ${tabs.map((tb) => `<button data-tab="${tb}" class="${state.tab === tb ? 'active' : ''}">${t(tb)}</button>`).join('')}
        </div>
        <div id="tab-content">${await tabContentHtml()}</div>
      ` : overviewHtml()}
    </main>
  </div>`;
}

function overviewHtml() {
  if (state.nav === 'quick') return quickChatHtml();
  if (state.nav === 'usage') return usageHtml();
  if (state.nav === 'credits') return creditsHtml();
  if (state.nav === 'account') return accountHtml();
  if (state.nav === 'integrations') return integrationsHtml();
  if (state.nav === 'teams') return teamsHtml();
  if (state.nav === 'admin') return adminHtml();
  return `
    <div class="hero" style="padding-top:0">
      <h2>${t('tagline')}</h2>
      <p class="lead">${t('heroLead')}</p>
      <button class="btn btn-primary" id="new-project-btn2">＋ ${t('newProject')}</button>
    </div>
    ${state.projects.length === 0
      ? `<div class="empty-state">${t('noProjects')}</div>`
      : `<div class="grid grid-2">${state.projects.map((pr) => `
          <div class="card">
            <h3>${esc(pr.name)}</h3>
            <p style="color:var(--text-muted)">${esc(pr.description || '')}</p>
            <p class="meta" style="color:var(--text-muted);font-size:.8rem;margin-top:8px">${esc(pr.created_at.slice(0, 10))}</p>
            <button class="btn btn-sm btn-primary" data-project="${pr.id}" style="margin-top:8px">${t('open')}</button>
          </div>`).join('')}</div>`}`;
}

function quickChatHtml() {
  return `
    <div class="card chat-box">
      <h3>${t('quickChat')}</h3>
      <div class="messages" id="messages"></div>
      <div class="chat-input-row">
        <textarea class="input" id="chat-input" placeholder="${t('sendMessage')}"></textarea>
        <button class="btn btn-primary" id="send-btn">${t('sendMessage')}</button>
      </div>
    </div>`;
}

function usageHtml() {
  return `<div class="card"><h3>${t('usage')}</h3><div class="loading" id="usage-loading">…</div><div id="usage-body"></div></div>`;
}

function accountHtml() {
  return `<div class="card"><h3>${t('account')}</h3>
    <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-bottom:12px">${t('accountHint')}</div>
    <div class="loading" id="account-loading">…</div><div id="account-body"></div></div>`;
}

/** Two-factor (TOTP) management: status, enroll, disable — Phase 7 tranche 3. */
async function loadAccount() {
  const body = document.getElementById('account-body');
  const loading = document.getElementById('account-loading');
  const show = (html) => { body.innerHTML = html; };
  const wireEnroll = (enrollment) => {
    const confirmBtn = document.getElementById('mfa-enable-btn');
    const errEl = document.getElementById('mfa-enroll-error');
    confirmBtn.onclick = async () => {
      const code = String(document.getElementById('mfa-enroll-code').value || '').trim();
      try {
        await API.post('/api/auth/mfa/enable', { secret: enrollment.secret, code });
        toast(t('toastMfaOn'));
        loadAccount();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
    };
  };
  try {
    const status = await API.get('/api/auth/mfa/status');
    if (loading) loading.remove();
    if (status.enabled) {
      show(`
        <h4 style="margin:0 0 8px">${t('mfaTitle')} — <span class="badge">${t('mfaOn')}</span></h4>
        <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-bottom:12px">${t('mfaDisableHint')}</div>
        <label class="field"><span>${t('mfaPassword')}</span><input class="input" id="mfa-disable-password" type="password" /></label>
        <label class="field"><span>${t('mfaCode')}</span><input class="input" id="mfa-disable-code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" /></label>
        <button class="btn btn-primary" id="mfa-disable-btn">${t('mfaDisable')}</button>
        <div class="error-text hidden" id="mfa-disable-error"></div>`);
      const errEl = document.getElementById('mfa-disable-error');
      document.getElementById('mfa-disable-btn').onclick = async () => {
        try {
          await API.post('/api/auth/mfa/disable', {
            password: document.getElementById('mfa-disable-password').value,
            code: String(document.getElementById('mfa-disable-code').value || '').trim(),
          });
          toast(t('toastMfaOff'));
          loadAccount();
        } catch (err) {
          errEl.textContent = err.message;
          errEl.classList.remove('hidden');
        }
      };
    } else {
      show(`
        <h4 style="margin:0 0 8px">${t('mfaTitle')} — <span class="badge">${t('mfaOff')}</span></h4>
        <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-bottom:12px">${t('mfaHint')}</div>
        <button class="btn btn-primary" id="mfa-setup-btn">${t('mfaEnable')}</button>
        <div id="mfa-enroll-slot"></div>`);
      document.getElementById('mfa-setup-btn').onclick = async () => {
        const enrollment = await API.post('/api/auth/mfa/setup');
        document.getElementById('mfa-enroll-slot').innerHTML = `
          <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin:12px 0">${t('mfaSetupHint')}</div>
          <label class="field"><span>${t('mfaSecretLabel')}</span><input class="input" id="mfa-secret" readonly value="${esc(enrollment.secret)}" /></label>
          <label class="field"><span>${t('mfaOtpauth')}</span><input class="input" id="mfa-otpauth" readonly value="${esc(enrollment.otpauthUrl)}" /></label>
          <label class="field"><span>${t('mfaCode')}</span><input class="input" id="mfa-enroll-code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" /></label>
          <button class="btn btn-primary" id="mfa-enable-btn">${t('mfaVerify')}</button>
          <div class="error-text hidden" id="mfa-enroll-error"></div>`;
        wireEnroll(enrollment);
      };
    }
  } catch (err) {
    if (loading) loading.textContent = err.message;
  }
}

function integrationsHtml() {
  return `<div class="card"><h3>${t('integrations')}</h3>
    <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-bottom:12px">${t('integrationsHint')}</div>
    <div class="loading" id="integrations-loading">…</div><div id="integrations-body"></div></div>`;
}

function teamsHtml() {
  return `<div class="card"><h3>${t('teams')}</h3>
    <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-bottom:12px">${t('teamsHint')}</div>
    <div class="loading" id="teams-loading">…</div><div id="teams-body"></div></div>`;
}

function creditsHtml() {
  return `<div class="card"><h3>${t('creditsNav')}</h3>
    <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-bottom:12px">${t('creditsHint')}</div>
    <div class="loading" id="credits-loading">…</div><div id="credits-body"></div></div>`;
}

async function loadCredits() {
  const loading = document.getElementById('credits-loading');
  const body = document.getElementById('credits-body');
  if (!body) return;
  try {
    const [summary, plansRes] = await Promise.all([
      API.get('/api/me/credits'),
      API.get('/api/plans'),
    ]);
    if (loading) loading.remove();
    const plans = plansRes.plans || [];
    const fmt = (n) => Number(n).toFixed(1);
    const kindLabel = (k) => (k === 'admin_adjustment' ? t('creditKindAdjustment')
      : k === 'plan_grant' ? t('creditKindPlan')
      : k === 'plan_renewal' ? t('creditKindRenewal') : k);
    body.innerHTML = `
      <div class="stat-cards">
        <div class="stat-card"><div class="value">${fmt(summary.credits)}</div><div class="label">${t('currentBalance')}</div></div>
        <div class="stat-card"><div class="value">${fmt(summary.granted)}</div><div class="label">${t('lifetimeGranted')}</div></div>
        <div class="stat-card"><div class="value">${fmt(summary.spent)}</div><div class="label">${t('lifetimeSpent')}</div></div>
        <div class="stat-card"><div class="value">${summary.subscription ? esc(summary.subscription.planName) : '—'}</div><div class="label">${t('currentPlan')}</div></div>
      </div>
      <h4 style="margin-top:18px">${t('plans')}</h4>
      <table class="data">
        <thead><tr><th>${t('planName')}</th><th>${t('monthlyCredits')}</th><th>${t('priceLabel')}</th></tr></thead>
        <tbody>${plans.map((p) => `<tr><td>${esc(p.name)}</td><td>${fmt(p.monthlyCredits)}</td><td style="direction:ltr;unicode-bidi:embed">${esc(p.priceDisplay)}</td></tr>`).join('')}</tbody>
      </table>
      <p class="meta" style="color:var(--text-muted);font-size:.8rem;margin-top:6px">${t('plansHint')}</p>
      <h4 style="margin-top:18px">${t('creditEvents')}</h4>
      ${summary.events.length === 0 ? `<div class="empty-state">${t('noCreditEvents')}</div>` : `
      <table class="data">
        <thead><tr><th>${t('eventKind')}</th><th>${t('deltaLabel')}</th><th>${t('reasonLabel')}</th><th>${t('dateLabel')}</th></tr></thead>
        <tbody>${summary.events.map((e) => `
          <tr><td>${kindLabel(e.kind)}</td>
          <td style="direction:ltr;unicode-bidi:embed;color:${e.delta >= 0 ? 'var(--success,inherit)' : 'var(--danger,inherit)'}">${e.delta >= 0 ? '+' : ''}${fmt(e.delta)}</td>
          <td>${esc(e.reason)}</td>
          <td>${esc(String(e.createdAt).slice(0, 19).replace('T', ' '))}</td></tr>`).join('')}
        </tbody>
      </table>`}`;
  } catch (err) {
    if (loading) loading.remove();
    toast(err.message || t('toastError'));
  }
}

function adminHtml() {
  return `<div class="card"><h3>${t('admin')}</h3>
    <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-bottom:12px">${t('adminHint')}</div>
    <div class="loading" id="admin-loading">…</div>
    <div id="admin-overview"></div>
    <h3 style="margin-top:24px">${t('adminUsers')}</h3>
    <div id="admin-users"></div>
    <h3 style="margin-top:24px">${t('backups')}</h3>
    <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-bottom:8px">${t('backupsHint')}</div>
    <button class="btn btn-sm" id="admin-backup-create">${t('createBackup')}</button>
    <div id="admin-backups" style="margin-top:10px"></div>
    <h3 style="margin-top:24px">${t('observability')}</h3>
    <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-bottom:8px">${t('observabilityHint')}</div>
    <div id="admin-metrics"></div>
    <h3 style="margin-top:24px">${t('adminErrors')}</h3>
    <div id="admin-errors"></div>
  </div>`;
}

async function tabContentHtml() {
  const p = state.project;
  switch (state.tab) {
    case 'chat': {
      const convs = state.conversations;
      return `
      <div class="card chat-box">
        <div class="messages" id="messages">
          ${state.messages.length === 0 ? `<div class="empty-state">${t('noMessages')}</div>` : state.messages.map(renderMsg).join('')}
        </div>
        <div class="chat-input-row">
          <textarea class="input" id="chat-input" placeholder="${t('sendMessage')}"></textarea>
          <button class="btn btn-primary" id="send-btn">${t('sendMessage')}</button>
        </div>
      </div>`;
    }
    case 'images': {
      await loadImages();
      return `
      <div class="card">
        <h3>${t('images')}</h3>
        <div class="chat-input-row" style="margin:var(--space-4) 0">
          <textarea class="input" id="image-prompt" rows="2" placeholder="${t('imagePrompt')}"></textarea>
        </div>
        <div class="chat-input-row" style="margin-bottom:12px">
          <select class="input" id="image-size" style="max-width:160px">
            <option value="1024x1024">1024 × 1024</option>
            <option value="1024x1792">1024 × 1792</option>
            <option value="1792x1024">1792 × 1024</option>
          </select>
          <button class="btn btn-primary" id="generate-image-btn">${t('generateImage')}</button>
        </div>
        <div id="images-list">
          ${state.images.length === 0 ? `<div class="empty-state">${t('noImages')}</div>` : `<div class="grid" style="grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:12px">` + state.images.map((img) => `
            <div class="card" style="padding:8px;margin:0">
              <a href="${API.fileUrl(`/api/artifacts/${img.id}/image`)}" target="_blank" rel="noopener">
                <img src="${API.fileUrl(`/api/artifacts/${img.id}/image`)}" alt="${esc(img.name)}" style="width:100%;height:140px;object-fit:cover;border-radius:6px" />
              </a>
              <div style="margin-top:6px;font-size:.78rem;color:var(--text-muted)">${esc(img.name)}</div>
              <div style="display:flex;gap:6px;margin-top:6px">
                <a class="btn btn-sm" href="${API.fileUrl(`/api/artifacts/${img.id}/image`)}" download>${t('download')}</a>
                <button class="btn btn-sm" data-edit-image="${img.id}">${t('editImage')}</button>
                <button class="btn btn-sm btn-danger" data-del-artifact="${img.id}">${t('deleteFile')}</button>
              </div>
              ${state.editingImageId === img.id ? `
              <div style="margin-top:8px">
                <textarea class="input" id="edit-image-prompt" rows="2" placeholder="${t('editPrompt')}"></textarea>
                <div style="display:flex;gap:6px;margin-top:6px">
                  <button class="btn btn-sm btn-primary" id="apply-edit-btn" data-apply-edit="${img.id}">${t('applyEdit')}</button>
                  <button class="btn btn-sm" id="cancel-edit-btn">${t('cancelEdit')}</button>
                </div>
              </div>` : ''}
            </div>`).join('') + '</div>'}
        </div>
      </div>`;
    }
    case 'branding': {
      await Promise.all([loadBranding(), loadFiles()]);
      const kit = state.branding || { name: '', colors: [], fonts: [], tone: '', assets: [] };
      const colorRow = (c) => `
        <div class="brand-color-row" style="display:grid;grid-template-columns:1fr 140px 44px;gap:8px;margin-bottom:8px">
          <input class="input" data-color-name value="${esc(c.name || '')}" placeholder="${t('brandColorName')}" />
          <input class="input" data-color-hex value="${esc(c.hex || '#000000')}" placeholder="#RRGGBB" />
          <span class="badge" data-color-swatch style="background:${esc(c.hex || '#000000')};width:100%;display:inline-block">&nbsp;</span>
        </div>`;
      const assetRow = (a) => `
        <div class="brand-asset-row" style="display:grid;grid-template-columns:1fr 130px 2fr;gap:8px;margin-bottom:8px">
          <input class="input" data-asset-name value="${esc(a.name || '')}" placeholder="${t('brandName')}" />
          <select class="input" data-asset-kind>
            ${['logo', 'image', 'icon'].map((k) => `<option value="${k}" ${a.kind === k ? 'selected' : ''}>${t('brandKinds')[k]}</option>`).join('')}
          </select>
          <select class="input" data-asset-file>
            <option value="">— ${t('assetFile')} —</option>
            ${state.files.map((f) => `<option value="${f.id}" ${a.fileId === f.id ? 'selected' : ''}>${esc(f.name)}</option>`).join('')}
          </select>
        </div>`;
      return `
      <div class="card">
        <h3>${t('branding')}</h3>
        <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-bottom:12px">${t('brandHint')}</div>
        <input class="input" id="brand-name" value="${esc(kit.name || '')}" placeholder="${t('brandName')}" style="margin-bottom:12px" />
        <h4>${t('brandColors')}</h4>
        <div id="brand-colors">${kit.colors.map(colorRow).join('')}</div>
        <button class="btn btn-sm" id="add-color-btn" style="margin-bottom:12px">+ ${t('addColor')}</button>
        <input class="input" id="brand-fonts" value="${esc((kit.fonts || []).join(', '))}" placeholder="${t('brandFonts')}" style="margin-bottom:12px" />
        <textarea class="input" id="brand-tone" rows="2" placeholder="${t('brandTone')}">${esc(kit.tone || '')}</textarea>
        <h4 style="margin-top:12px">${t('brandAssets')}</h4>
        <div id="brand-assets">${(kit.assets || []).map(assetRow).join('')}</div>
        <button class="btn btn-sm" id="add-asset-btn" style="margin-bottom:12px">+ ${t('addAsset')}</button>
        <div><button class="btn btn-primary" id="save-branding-btn">${t('saveBranding')}</button></div>
      </div>`;
    }
    case 'decks': {
      await Promise.all([loadDeckTemplates(), loadDecks()]);
      const nameOf = (tpl) => (state.lang === 'en' ? tpl.nameEn : tpl.nameAr);
      const descOf = (tpl) => (state.lang === 'en' ? tpl.descEn : tpl.descAr);
      return `
      <div class="card">
        <h3>${t('decks')}</h3>
        <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-bottom:12px">${t('deckHint')}</div>
        <div style="margin-bottom:8px">
          <label style="display:block;font-size:.85rem;color:var(--text-muted);margin-bottom:4px">${t('deckTemplates')}</label>
          <select class="input" id="deck-template" style="max-width:420px">
            ${state.deckTemplates.map((tpl) => `<option value="${esc(tpl.id)}">${esc(nameOf(tpl))}</option>`).join('')}
          </select>
          <div id="deck-template-desc" style="font-size:.8rem;color:var(--text-muted);margin-top:4px;max-width:420px">
            ${state.deckTemplates.length ? esc(descOf(state.deckTemplates.find((x) => x.id === state.deckTemplates[0].id) || state.deckTemplates[0])) : ''}
          </div>
        </div>
        <div class="chat-input-row" style="margin-bottom:12px">
          <textarea class="input" id="deck-topic" rows="2" placeholder="${t('deckTopic')}"></textarea>
          <button class="btn btn-primary" id="generate-deck-btn">${t('generateDeck')}</button>
        </div>
        <div id="decks-list">
          ${state.decks.length === 0 ? `<div class="empty-state">${t('noDecks')}</div>` : state.decks.map((d) => `
            <div class="file-row">
              <div>
                <strong>${esc(d.name)}</strong>
                <span class="badge">${esc(d.kind || '')}</span>
                <span class="badge">${t('version')} ${d.version}</span>
                <div class="meta" style="color:var(--text-muted);font-size:.78rem">${esc(d.updated_at.slice(0, 16).replace('T', ' '))}</div>
              </div>
              <div style="display:flex;gap:6px">
                <a class="btn btn-sm btn-primary" href="${API.fileUrl(`/api/artifacts/${d.id}/deck.pdf`)}">${t('downloadPdf')}</a>
                <button class="btn btn-sm btn-danger" data-del-artifact="${d.id}">${t('deleteFile')}</button>
              </div>
            </div>`).join('')}
        </div>
      </div>`;
    }
    case 'code': {
      const run = state.codeRun;
      return `
      <div class="card">
        <h3>${t('code')}</h3>
        <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-bottom:12px">${t('codeHint')}</div>
        <textarea class="input" id="code-input" rows="10" style="font-family:monospace;direction:ltr;text-align:left" placeholder="${esc(t('codePlaceholder'))}">${esc(state.codeInput || '')}</textarea>
        <div class="chat-input-row" style="margin-top:8px">
          <button class="btn btn-primary" id="run-code-btn">${t('runCode')}</button>
        </div>
        <div id="code-run-result" style="margin-top:12px">
          ${!run ? `<div class="empty-state">${t('noCodeRun')}</div>` : `
          <h4>${t('codeOutput')}</h4>
          <pre style="background:var(--bg-canvas, #10131C);border:1px solid var(--border, #2a2f3d);border-radius:6px;padding:10px;direction:ltr;text-align:left;white-space:pre-wrap;max-height:220px;overflow:auto;font-size:.8rem">${run.logs.length ? esc(run.logs.map((l) => (l.level === 'error' ? '[error] ' : l.level === 'warn' ? '[warn] ' : '') + l.text).join('\n')) : '—'}</pre>
          ${run.logsTruncated ? `<div class="badge">${t('codeTruncated')}</div>` : ''}
          <h4>${run.error ? t('codeError') : t('codeResult')}</h4>
          ${run.error ? `<pre style="color:#e0785f;border:1px solid var(--border, #2a2f3d);border-radius:6px;padding:10px;direction:ltr;text-align:left;white-space:pre-wrap;font-size:.8rem">${esc(run.error.kind + ': ' + run.error.message)}</pre>` : `<pre style="border:1px solid var(--border, #2a2f3d);border-radius:6px;padding:10px;direction:ltr;text-align:left;white-space:pre-wrap;font-size:.8rem">${esc(run.result === null ? 'undefined' : run.result)}</pre>`}
          <div class="meta" style="color:var(--text-muted);font-size:.78rem">${t('codeDuration')}: ${run.durationMs}ms</div>`}
        </div>
      </div>`;
    }
    case 'analysis': {
      const rep = state.analysisResult;
      const a = rep ? rep.analysis : null;
      const sevLabel = (s) => s === 'critical' ? t('severityCritical') : s === 'warning' ? t('severityWarning') : t('severityInfo');
      await loadAnalyses();
      return `
      <div class="card">
        <h3>${t('analysis')}</h3>
        <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-bottom:12px">${t('analysisHint')}</div>
        <textarea class="input" id="analysis-focus" rows="2" placeholder="${esc(t('analysisPlaceholder'))}">${esc(state.analysisFocus || '')}</textarea>
        <div class="chat-input-row" style="margin-top:8px">
          <button class="btn btn-primary" id="analyze-btn">${t('runAnalysis')}</button>
        </div>
        <div id="analysis-result" style="margin-top:12px">
          ${!a ? `<div class="empty-state">${t('noAnalysisYet')}</div>` : `
          <h4>${t('analysisSummary')}</h4>
          <p>${esc(a.summary)}</p>
          ${a.languages && a.languages.length ? `<h4>${t('analysisLanguages')}</h4><div>${a.languages.map((l) => `<span class="badge">${esc(l)}</span>`).join(' ')}</div>` : ''}
          ${a.stack && a.stack.length ? `<h4>${t('analysisStack')}</h4><div>${a.stack.map((s) => `<span class="badge">${esc(s)}</span>`).join(' ')}</div>` : ''}
          <h4>${t('analysisFindings')}</h4>
          <div id="analysis-findings">
            ${(a.findings || []).length ? a.findings.map((f) => `
            <div class="file-row">
              <div>
                <span class="badge">${sevLabel(f.severity)}</span> <strong>${esc(f.area || '—')}</strong>
                <div>${esc(f.description)}</div>
                ${f.suggestion ? `<div class="meta" style="color:var(--text-muted);font-size:.78rem">→ ${esc(f.suggestion)}</div>` : ''}
              </div>
            </div>`).join('') : `<div class="empty-state">${t('analysisNoFindings')}</div>`}
          </div>
          ${a.suggestions && a.suggestions.length ? `
          <h4>${t('analysisSuggestions')}</h4>
          <ul>${a.suggestions.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>` : ''}
          ${rep.context ? `<div class="meta" style="color:var(--text-muted);font-size:.78rem">${t('analysisContext')}: ${rep.context.includedFiles}/${rep.context.totalFiles} ${t('analysisIncluded')} • ${rep.context.truncatedFiles} ${t('analysisTruncated')} • ${rep.context.skippedFiles} ${t('analysisSkipped')}</div>` : ''}
        `}
        </div>
        <h4 style="margin-top:16px">${t('previousAnalyses')}</h4>
        <div id="analyses-list">
          ${state.analyses.length === 0 ? `<div class="empty-state">—</div>` : state.analyses.map((x) => `
          <div class="file-row">
            <div><strong>${esc(x.name)}</strong>
              <div class="meta" style="color:var(--text-muted);font-size:.78rem">${esc(x.updated_at.slice(0, 16).replace('T', ' '))}</div>
            </div>
            <button class="btn btn-sm btn-primary" data-view-analysis="${x.id}">${t('analysisView')}</button>
          </div>`).join('')}
        </div>
      </div>`;
    }
    case 'tests': {
      const rep = state.testgenResult;
      const suite = rep ? rep.suite : null;
      const caseBadge = (c) => c.outcome.ok
        ? `<span class="badge">${t('caseOk')}</span>`
        : `<span class="badge" style="color:#e0785f">${c.outcome.error && c.outcome.error.kind === 'SyntaxError' ? t('caseSyntax') : c.outcome.error && c.outcome.error.kind === 'TimeoutError' ? t('caseTimeout') : t('caseFailed')}</span>`;
      await loadFiles();
      await loadTestSuites();
      return `
      <div class="card">
        <h3>${t('tests')}</h3>
        <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-bottom:12px">${t('testsHint')}</div>
        <div class="chat-input-row" style="margin-bottom:8px">
          <select class="input" id="testgen-target">
            <option value="">${t('testsWholeRepo')}</option>
            ${state.files.map((f) => `<option value="${esc(f.name)}" ${rep && rep.suite && rep.suite.target === f.name ? 'selected' : ''}>${esc(f.name)}</option>`).join('')}
          </select>
          <button class="btn btn-primary" id="generate-tests-btn">${t('generateTests')}</button>
        </div>
        <div id="testgen-result" style="margin-top:12px">
          ${!suite ? `<div class="empty-state">${t('noTestSuite')}</div>` : `
          ${suite.target ? `<div class="meta" style="color:var(--text-muted);font-size:.78rem">${t('testsTarget')}: ${esc(suite.target)}</div>` : ''}
          ${rep.execution ? `<div class="meta" style="color:var(--text-muted);font-size:.78rem">${t('testsExecution')}: ${rep.execution.casesRun} ${t('testsRan')} • ${rep.execution.casesOk} ${t('testsOk')} • ${rep.execution.casesFailed} ${t('testsFailed')}</div>` : ''}
          ${suite.notes ? `<h4>${t('testsNotes')}</h4><p>${esc(suite.notes)}</p>` : ''}
          <h4>${t('testsCases')}</h4>
          ${(suite.cases || []).map((c) => `
          <div class="file-row" style="flex-direction:column;align-items:stretch;gap:6px">
            <div>${caseBadge(c)} <strong>${esc(c.name)}</strong>
              <span class="meta" style="color:var(--text-muted);font-size:.78rem">${c.outcome.durationMs}ms</span>
            </div>
            <pre style="background:var(--bg-canvas, #10131C);border:1px solid var(--border, #2a2f3d);border-radius:6px;padding:10px;direction:ltr;text-align:left;white-space:pre-wrap;max-height:220px;overflow:auto;font-size:.8rem;margin:0">${esc(c.code)}</pre>
            ${c.outcome.error ? `<div class="meta" style="color:#e0785f;font-size:.78rem">${esc(c.outcome.error.kind)}: ${esc(c.outcome.error.message)}</div>` : (c.outcome.result !== null ? `<div class="meta" style="color:var(--text-muted);font-size:.78rem;direction:ltr;text-align:left">→ ${esc(c.outcome.result)}</div>` : '')}
          </div>`).join('')}
          ${rep.context ? `<div class="meta" style="color:var(--text-muted);font-size:.78rem">${t('analysisContext')}: ${rep.context.includedFiles}/${rep.context.totalFiles} ${t('analysisIncluded')} • ${rep.context.truncatedFiles} ${t('analysisTruncated')} • ${rep.context.skippedFiles} ${t('analysisSkipped')}</div>` : ''}
        `}
        </div>
        <h4 style="margin-top:16px">${t('previousTestSuites')}</h4>
        <div id="testsuites-list">
          ${state.testSuites.length === 0 ? `<div class="empty-state">—</div>` : state.testSuites.map((x) => `
          <div class="file-row">
            <div><strong>${esc(x.name)}</strong>
              <div class="meta" style="color:var(--text-muted);font-size:.78rem">${esc(x.updated_at.slice(0, 16).replace('T', ' '))}</div>
            </div>
            <button class="btn btn-sm btn-primary" data-view-suite="${x.id}">${t('testsView')}</button>
          </div>`).join('')}
        </div>
      </div>`;
    }
    case 'review': {
      const rep = state.reviewResult;
      const review = rep ? rep.review : null;
      const verdictLabel = (v) => v === 'approve' ? t('verdictApprove') : v === 'request_changes' ? t('verdictRequestChanges') : t('verdictComment');
      const sevLabel = (s) => s === 'critical' ? t('severityCritical') : s === 'warning' ? t('severityWarning') : t('severityInfo');
      await loadFiles();
      await loadReviews();
      return `
      <div class="card">
        <h3>${t('review')}</h3>
        <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-bottom:12px">${t('reviewHint')}</div>
        <div class="chat-input-row" style="margin-bottom:8px">
          <select class="input" id="review-target">
            <option value="">${t('reviewWholeRepo')}</option>
            ${state.files.map((f) => `<option value="${esc(f.name)}" ${review && review.target === f.name ? 'selected' : ''}>${esc(f.name)}</option>`).join('')}
          </select>
          <select class="input" id="review-perspective">
            <option value="general">${t('perspectiveGeneral')}</option>
            <option value="security" ${review && review.perspective === 'security' ? 'selected' : ''}>${t('perspectiveSecurity')}</option>
            <option value="performance" ${review && review.perspective === 'performance' ? 'selected' : ''}>${t('perspectivePerformance')}</option>
            <option value="maintainability" ${review && review.perspective === 'maintainability' ? 'selected' : ''}>${t('perspectiveMaintainability')}</option>
          </select>
          <button class="btn btn-primary" id="run-review-btn">${t('runReview')}</button>
        </div>
        <div id="review-result" style="margin-top:12px">
          ${!review ? `<div class="empty-state">${t('noReviewYet')}</div>` : `
          <div><span class="badge" style="font-size:.85rem">${verdictLabel(review.verdict)}</span>
            <span class="meta" style="color:var(--text-muted);font-size:.78rem">${t('reviewPerspective')}: ${t(review.perspective === 'security' ? 'perspectiveSecurity' : review.perspective === 'performance' ? 'perspectivePerformance' : review.perspective === 'maintainability' ? 'perspectiveMaintainability' : 'perspectiveGeneral')}</span>
            ${rep.verification ? `<span class="meta" style="color:var(--text-muted);font-size:.78rem"> • ${t('reviewQuotes')}: ${rep.verification.quotesVerified}/${rep.verification.findingsTotal}</span>` : ''}
          </div>
          <h4>${t('reviewSummary')}</h4>
          <p>${esc(review.summary)}</p>
          <h4>${t('reviewFindings')}</h4>
          ${(review.findings || []).length ? review.findings.map((f) => `
          <div class="file-row" style="flex-direction:column;align-items:stretch;gap:6px">
            <div>
              <span class="badge">${sevLabel(f.severity)}</span> <strong>${esc(f.area || '—')}</strong>
              ${f.quoteVerified
                ? `<span class="badge">${t('quoteVerified')}${f.quoteFile ? ` · ${esc(f.quoteFile)}` : ''}</span>`
                : `<span class="badge" style="color:#e0785f">${t('quoteUnverified')}</span>`}
            </div>
            <blockquote style="margin:0;border-inline-start:3px solid var(--border, #2a2f3d);padding:4px 10px;direction:ltr;text-align:left;font-family:monospace;font-size:.78rem;white-space:pre-wrap">${esc(f.quote)}</blockquote>
            <div>${esc(f.description)}</div>
            ${f.suggestion ? `<div class="meta" style="color:var(--text-muted);font-size:.78rem">→ ${esc(f.suggestion)}</div>` : ''}
          </div>`).join('') : `<div class="empty-state">${t('analysisNoFindings')}</div>`}
          ${(review.suggestions || []).length ? `
          <h4>${t('reviewSuggestions')}</h4>
          <ul>${review.suggestions.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>` : ''}
          ${rep.context ? `<div class="meta" style="color:var(--text-muted);font-size:.78rem">${t('analysisContext')}: ${rep.context.includedFiles}/${rep.context.totalFiles} ${t('analysisIncluded')} • ${rep.context.truncatedFiles} ${t('analysisTruncated')} • ${rep.context.skippedFiles} ${t('analysisSkipped')}</div>` : ''}
        `}
        </div>
        <h4 style="margin-top:16px">${t('previousReviews')}</h4>
        <div id="reviews-list">
          ${state.reviews.length === 0 ? `<div class="empty-state">—</div>` : state.reviews.map((x) => `
          <div class="file-row">
            <div><strong>${esc(x.name)}</strong>
              <div class="meta" style="color:var(--text-muted);font-size:.78rem">${esc(x.updated_at.slice(0, 16).replace('T', ' '))}</div>
            </div>
            <button class="btn btn-sm btn-primary" data-view-review="${x.id}">${t('reviewView')}</button>
          </div>`).join('')}
        </div>
      </div>`;
    }
    case 'git': {
      const st = state.gitStatus;
      const det = state.commitDetail;
      const changeBadge = (c) => c.status === 'added'
        ? `<span class="badge">${t('gitAdded')}</span>`
        : c.status === 'removed'
          ? `<span class="badge" style="color:#e0785f">${t('gitRemoved')}</span>`
          : `<span class="badge" style="color:#d9a85f">${t('gitModified')}</span>`;
      const diffNote = (c) => [
        c.diffTruncated ? `<div class="meta" style="color:var(--text-muted);font-size:.75rem">(${t('gitDiffTruncated')})</div>` : '',
        c.diffSkipped === 'too-large' ? `<div class="meta" style="color:var(--text-muted);font-size:.75rem">(${t('gitDiffTooLarge')})</div>` : '',
        c.diffSkipped === 'too-many-files' ? `<div class="meta" style="color:var(--text-muted);font-size:.75rem">(${t('gitDiffTooMany')})</div>` : '',
      ].join('');
      await loadGitStatus();
      await loadCommits();
      return `
      <div class="card">
        <h3>${t('git')}</h3>
        <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-bottom:12px">${t('gitHint')}</div>
        <div class="chat-input-row" style="margin-bottom:8px">
          <input class="input" id="git-message" placeholder="${t('gitMessage')}" value="${esc(state.gitMessage)}" />
          <button class="btn btn-primary" id="git-commit-btn">${t('gitCommit')}</button>
        </div>
        <h4>${t('gitStatusTitle')}</h4>
        ${st.head
          ? `<div class="meta" style="color:var(--text-muted);font-size:.78rem;margin-bottom:8px">${t('gitHead')}: <span style="direction:ltr;unicode-bidi:embed;font-family:monospace">${esc(st.head.gitSha.slice(0, 10))}</span> — ${esc(st.head.message)}</div>`
          : `<div class="meta" style="color:var(--text-muted);font-size:.78rem;margin-bottom:8px">${t('gitNoHead')}</div>`}
        ${st.clean
          ? `<div class="empty-state">${t('gitClean')}</div>`
          : `<div class="meta" style="color:var(--text-muted);font-size:.78rem;margin-bottom:8px">${t('gitUncommitted')}: +${st.summary.added} ~${st.summary.modified} -${st.summary.removed}</div>
          ${st.changes.map((c) => `
          <div class="file-row" style="flex-direction:column;align-items:stretch;gap:6px">
            <div>${changeBadge(c)} <strong>${esc(c.name)}</strong>
              <span class="meta" style="color:var(--text-muted);font-size:.78rem;direction:ltr">${c.baseSize} → ${c.headSize}</span>
            </div>
            ${c.diff ? `<pre style="background:var(--bg-canvas, #10131C);border:1px solid var(--border, #2a2f3d);border-radius:6px;padding:10px;direction:ltr;text-align:left;white-space:pre-wrap;max-height:220px;overflow:auto;font-size:.78rem;margin:0">${esc(c.diff.map((o) => o.op + o.text).join('\n'))}</pre>` : ''}
            ${diffNote(c)}
          </div>`).join('')}`}
        ${det ? `
        <h4 style="margin-top:16px">${t('gitFiles')} — <span style="direction:ltr;unicode-bidi:embed;font-family:monospace">${esc(det.commit.gitSha.slice(0, 10))}</span></h4>
        <div class="meta" style="color:var(--text-muted);font-size:.78rem;margin-bottom:8px">${esc(det.commit.message)}</div>
        ${det.files.map((f) => `
          <div class="file-row">
            <div><strong>${esc(f.name)}</strong> <span class="badge">${esc(f.mime || '—')}</span>
              <span class="meta" style="color:var(--text-muted);font-size:.78rem">${f.size}</span>
            </div>
          </div>`).join('')}` : ''}
        <h4 style="margin-top:16px">${t('gitCommitsList')}</h4>
        ${state.commits.length === 0 ? `<div class="empty-state">${t('gitNoCommits')}</div>` : state.commits.map((c) => `
          <div class="file-row">
            <div><strong>${esc(c.message)}</strong>
              <div class="meta" style="color:var(--text-muted);font-size:.78rem">
                <span style="direction:ltr;unicode-bidi:embed;font-family:monospace">${esc(c.git_sha.slice(0, 10))}</span> • ${c.files_count} • ${esc(c.created_at.slice(0, 16).replace('T', ' '))}
              </div>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button class="btn btn-sm btn-primary" data-view-commit="${c.id}">${t('gitView')}</button>
              <button class="btn btn-sm" data-restore-commit="${c.id}">${t('gitRestore')}</button>
              <a class="btn btn-sm" href="${API.fileUrl(`/api/projects/${state.project.id}/commits/${c.id}/export`)}">${t('gitExport')}</a>
            </div>
          </div>`).join('')}
      </div>`;
    }
    case 'agents': {
      const TOOL_LABELS = { analysis: t('toolAnalysis'), tests: t('toolTests'), review: t('toolReview'), code: t('toolCode'), chat: t('toolChat') };
      const runStatusLabel = (s) => s === 'pending_approval' ? t('runStatusPending')
        : s === 'running' ? t('runStatusRunning')
        : s === 'completed' ? t('runStatusCompleted')
        : s === 'stopped' ? t('runStatusStopped')
        : s === 'rejected' ? t('runStatusRejected')
        : t('runStatusFailed');
      const stepBadge = (s) => s === 'ok' ? `<span class="badge">${t('stepOk')}</span>`
        : s === 'failed' ? `<span class="badge" style="color:#e0785f">${t('stepFailed')}</span>`
        : `<span class="badge" style="color:#e0785f">${t('stepInvalid')}</span>`;
      const rd = state.agentRunDetail;
      await loadAgents();
      return `
      <div class="card">
        <h3>${t('agents')}</h3>
        <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-bottom:12px">${t('agentsHint')}</div>
        <h4>${t('createAgent')}</h4>
        <div class="grid" style="grid-template-columns:1fr 2fr;gap:8px;margin:8px 0">
          <input class="input" id="agent-name" placeholder="${t('agentName')}" />
          <input class="input" id="agent-max-steps" type="number" min="1" max="8" value="4" placeholder="${t('agentMaxSteps')}" />
        </div>
        <textarea class="input" id="agent-goal" placeholder="${t('agentGoal')}" style="margin-bottom:8px"></textarea>
        <div class="chat-input-row" style="margin-bottom:8px;flex-wrap:wrap">
          <span class="meta" style="color:var(--text-muted);font-size:.78rem;align-self:center">${t('agentTools')}:</span>
          ${['analysis', 'tests', 'review', 'code', 'chat'].map((tool) => `<label style="display:flex;align-items:center;gap:4px;font-size:.8rem"><input type="checkbox" data-agent-tool="${tool}" checked /> ${TOOL_LABELS[tool]}</label>`).join('')}
        </div>
        <div class="chat-input-row" style="margin-bottom:8px;flex-wrap:wrap">
          <input class="input" id="agent-max-credits" type="number" min="0" max="5" step="0.1" value="1" placeholder="${t('agentMaxCredits')}" style="max-width:180px" />
          <label style="display:flex;align-items:center;gap:6px;font-size:.8rem"><input type="checkbox" id="agent-approval" /> ${t('agentApproval')}</label>
          <button class="btn btn-primary" id="create-agent-btn">${t('createAgent')}</button>
        </div>
        <h4 style="margin-top:16px">${t('agents')}</h4>
        ${state.agents.length === 0 ? `<div class="empty-state">${t('noAgents')}</div>` : state.agents.map((a) => `
          <div class="file-row">
            <div><strong>${esc(a.name)}</strong>
              ${a.tools.map((tool) => `<span class="badge">${TOOL_LABELS[tool] || tool}</span>`).join(' ')}
              ${a.require_approval ? `<span class="badge" style="color:#d9a85f">${t('agentApprovalRequired')}</span>` : ''}
              <div class="meta" style="color:var(--text-muted);font-size:.78rem">≤${a.max_steps} ${t('agentMaxSteps').replace(/\(.*\)/, '')} · ≤${a.max_credits} ${t('agentMaxCredits').replace(/\(.*\)/, '')}</div>
            </div>
            <div style="display:flex;gap:6px">
              <button class="btn btn-sm btn-primary" data-run-agent="${a.id}">${t('runAgent')}</button>
              <button class="btn btn-sm" data-agent-runs="${a.id}">${t('viewAgentRuns')}</button>
            </div>
          </div>`).join('')}
        ${rd ? `
        <h4 style="margin-top:16px">${t('agentRuns')} — #${rd.run.id}</h4>
        <div><span class="badge" style="font-size:.85rem">${runStatusLabel(rd.run.status)}</span>
          <span class="meta" style="color:var(--text-muted);font-size:.78rem"> · ${t('runCredits')}: ${Number(rd.run.credits_spent).toFixed(2)} · ${rd.run.steps_done} ${t('runSteps')}</span>
        </div>
        ${rd.run.status === 'pending_approval' ? `
        <div class="chat-input-row" style="margin:8px 0">
          <button class="btn btn-sm btn-primary" data-approve-run="${rd.run.id}">${t('runApprove')}</button>
          <button class="btn btn-sm btn-danger" data-reject-run="${rd.run.id}">${t('runReject')}</button>
        </div>` : ''}
        ${rd.run.reason ? `<div class="meta" style="color:var(--text-muted);font-size:.78rem">${t('runReason')}: ${esc(rd.run.reason)}</div>` : ''}
        ${rd.run.final ? `<h4>${t('runFinal')}</h4><p>${esc(rd.run.final)}</p>` : ''}
        ${rd.steps.length ? `<h4>${t('runSteps')}</h4>
          ${rd.steps.map((s) => `
          <div class="file-row" style="flex-direction:column;align-items:stretch;gap:6px">
            <div>${stepBadge(s.status)} <strong style="direction:ltr;unicode-bidi:embed">${esc(s.tool)}</strong>
              <span class="meta" style="color:var(--text-muted);font-size:.78rem">· ${Number(s.cost_credits).toFixed(2)}</span>
            </div>
            <div style="font-size:.85rem">${esc(s.summary)}</div>
          </div>`).join('')}` : ''}
        ` : ''}
      </div>`;
    }
    case 'workflows': {
      const TOOL_LABELS = { analysis: t('toolAnalysis'), tests: t('toolTests'), review: t('toolReview'), code: t('toolCode'), chat: t('toolChat') };
      const EVENT_LABELS = { file_uploaded: t('eventFileUploaded'), commit_created: t('eventCommitCreated'), analysis_completed: t('eventAnalysisCompleted'), tests_completed: t('eventTestsCompleted'), review_completed: t('eventReviewCompleted') };
      const TRIGGER_EVENT_KEYS = ['file_uploaded', 'commit_created', 'analysis_completed', 'tests_completed', 'review_completed'];
      const INTERVAL_OPTIONS = [
        { value: 5, key: 'interval5m' }, { value: 15, key: 'interval15m' }, { value: 30, key: 'interval30m' },
        { value: 60, key: 'interval1h' }, { value: 360, key: 'interval6h' }, { value: 720, key: 'interval12h' },
        { value: 1440, key: 'interval1d' },
      ];
      const runStatusLabel = (s) => s === 'pending_approval' ? t('runStatusPending')
        : s === 'running' ? t('runStatusRunning')
        : s === 'completed' ? t('runStatusCompleted')
        : s === 'stopped' ? t('runStatusStopped')
        : s === 'rejected' ? t('runStatusRejected')
        : t('runStatusFailed');
      const stepBadge = (s) => s === 'ok' ? `<span class="badge">${t('stepOk')}</span>`
        : `<span class="badge" style="color:#e0785f">${t('stepFailed')}</span>`;
      const wf = state.workflowDraft;
      await loadWorkflows();
      await loadTriggers();
      await loadSchedules();
      const stepFields = (step, idx) => {
        const inputId = (f) => `wf-step-${idx}-${f}`;
        const val = (f) => esc(String(step.input[f] ?? ''));
        const toolInput = (f, label) => `<input class="input" id="${inputId(f)}" value="${val(f)}" data-wf-step="${idx}" data-wf-field="${f}" placeholder="${label}" />`;
        let fields = '';
        if (step.tool === 'analysis') {
          fields = toolInput('focus', t('stepInputFocus'));
        } else if (step.tool === 'tests') {
          fields = toolInput('target', t('stepInputTarget')) + toolInput('focus', t('stepInputFocus'));
        } else if (step.tool === 'review') {
          const perspectives = ['general', 'security', 'performance', 'maintainability'];
          fields = toolInput('target', t('stepInputTarget'))
            + `<select class="input" id="${inputId('perspective')}" data-wf-step="${idx}" data-wf-field="perspective">
              ${perspectives.map((p) => `<option value="${p}" ${step.input.perspective === p ? 'selected' : ''}>${p}</option>`).join('')}
            </select>`
            + toolInput('focus', t('stepInputFocus'));
        } else if (step.tool === 'code') {
          fields = `<textarea class="input" id="${inputId('code')}" data-wf-step="${idx}" data-wf-field="code" placeholder="${t('stepInputCode')}" style="min-height:80px;direction:ltr">${val('code')}</textarea>`;
        } else {
          fields = `<textarea class="input" id="${inputId('message')}" data-wf-step="${idx}" data-wf-field="message" placeholder="${t('stepInputMessage')}" style="min-height:60px">${val('message')}</textarea>`;
        }
        return fields;
      };
      const rd = state.workflowRunDetail;
      return `
      <div class="card">
        <h3>${t('workflows')}</h3>
        <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-bottom:12px">${t('workflowsHint')}</div>
        <h4>${t('createWorkflow')}</h4>
        <div class="grid" style="grid-template-columns:1fr 1fr;gap:8px;margin:8px 0">
          <input class="input" id="workflow-name" value="${esc(wf.name)}" placeholder="${t('workflowName')}" />
          <input class="input" id="workflow-description" value="${esc(wf.description)}" placeholder="${t('workflowDescription')}" />
        </div>
        <h4>${t('workflowSteps')}</h4>
        ${wf.steps.length === 0 ? `<div class="meta" style="color:var(--text-muted);font-size:.8rem">${t('noWorkflows')}</div>` : wf.steps.map((step, idx) => `
        <div class="file-row" style="flex-direction:column;align-items:stretch;gap:6px;margin:6px 0">
          <div class="chat-input-row" style="flex-wrap:wrap">
            <span class="badge">#${idx + 1}</span>
            <select class="input" data-wf-tool="${idx}" style="max-width:180px">
              ${['analysis', 'tests', 'review', 'code', 'chat'].map((tool) => `<option value="${tool}" ${step.tool === tool ? 'selected' : ''}>${TOOL_LABELS[tool]}</option>`).join('')}
            </select>
            <button class="btn btn-sm btn-danger" data-wf-remove="${idx}">${t('removeStep')}</button>
          </div>
          <div class="chat-input-row" style="flex-wrap:wrap">${stepFields(step, idx)}</div>
          ${idx > 0 ? `<div class="meta" style="color:var(--text-muted);font-size:.75rem">${t('pipingHint')}: ${Array.from({ length: idx }, (_, k) => `{{steps.${k + 1}.summary}}`).join(' · ')}</div>` : ''}
        </div>`).join('')}
        <div class="chat-input-row" style="margin:8px 0;flex-wrap:wrap">
          <button class="btn btn-sm" id="add-workflow-step-btn">${t('addStep')}</button>
          <input class="input" id="workflow-max-credits" type="number" min="0" max="5" step="0.1" value="${wf.maxCredits}" placeholder="${t('workflowMaxCredits')}" style="max-width:180px" />
          <label style="display:flex;align-items:center;gap:6px;font-size:.8rem"><input type="checkbox" id="workflow-approval" ${wf.requireApproval ? 'checked' : ''} /> ${t('workflowApproval')}</label>
          <button class="btn btn-primary" id="create-workflow-btn">${t('createWorkflow')}</button>
        </div>
        <h4 style="margin-top:16px">${t('workflows')}</h4>
        ${state.workflows.length === 0 ? `<div class="empty-state">${t('noWorkflows')}</div>` : state.workflows.map((w) => `
          <div class="file-row">
            <div><strong>${esc(w.name)}</strong>
              ${w.steps.map((s) => `<span class="badge">${TOOL_LABELS[s.tool] || s.tool}</span>`).join(' → ')}
              ${w.require_approval ? `<span class="badge" style="color:#d9a85f">${t('workflowApprovalRequired')}</span>` : ''}
              <div class="meta" style="color:var(--text-muted);font-size:.78rem">≤${w.max_credits} ${t('workflowMaxCredits')}${w.description ? ` · ${esc(w.description)}` : ''}</div>
            </div>
            <div style="display:flex;gap:6px">
              <button class="btn btn-sm btn-primary" data-run-workflow="${w.id}">${t('runWorkflow')}</button>
              <button class="btn btn-sm" data-workflow-runs="${w.id}">${t('viewWorkflowRuns')}</button>
            </div>
          </div>`).join('')}
        ${rd ? `
        <h4 style="margin-top:16px">${t('workflowRuns')} — #${rd.run.id}</h4>
        <div><span class="badge" style="font-size:.85rem">${runStatusLabel(rd.run.status)}</span>
          <span class="meta" style="color:var(--text-muted);font-size:.78rem"> · ${t('runCredits')}: ${Number(rd.run.credits_spent).toFixed(2)} · ${rd.run.steps_done} ${t('runSteps')}</span>
        </div>
        ${rd.run.status === 'pending_approval' ? `
        <div class="chat-input-row" style="margin:8px 0">
          <button class="btn btn-sm btn-primary" data-wf-approve-run="${rd.run.id}">${t('runApprove')}</button>
          <button class="btn btn-sm btn-danger" data-wf-reject-run="${rd.run.id}">${t('runReject')}</button>
        </div>` : ''}
        ${rd.run.triggered_by ? `<div class="meta" style="color:var(--text-muted);font-size:.78rem">${rd.run.triggered_by === 'schedule' ? '⏰' : '⚡'} ${t('triggeredBy')}: ${rd.run.triggered_by === 'schedule' ? t('scheduleBadge') : (EVENT_LABELS[rd.run.triggered_by] || rd.run.triggered_by)}</div>` : ''}
        ${rd.run.reason ? `<div class="meta" style="color:var(--text-muted);font-size:.78rem">${t('runReason')}: ${esc(rd.run.reason)}</div>` : ''}
        ${rd.steps.length ? `<h4>${t('runSteps')}</h4>
          ${rd.steps.map((s) => `
          <div class="file-row" style="flex-direction:column;align-items:stretch;gap:6px">
            <div>${stepBadge(s.status)} <strong style="direction:ltr;unicode-bidi:embed">${esc(s.tool)}</strong>
              <span class="meta" style="color:var(--text-muted);font-size:.78rem">· ${Number(s.cost_credits).toFixed(2)}</span>
            </div>
            <div style="font-size:.85rem">${esc(s.summary)}</div>
          </div>`).join('')}` : ''}
        ` : ''}
        <h4 style="margin-top:16px">${t('triggers')}</h4>
        <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-bottom:12px">${t('triggersHint')}</div>
        <div class="chat-input-row" style="flex-wrap:wrap">
          <select class="input" id="trigger-workflow" style="max-width:220px">
            <option value="">${t('triggerWorkflow')}</option>
            ${state.workflows.map((w) => `<option value="${w.id}" ${String(state.triggerDraft.workflowId) === String(w.id) ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}
          </select>
          <select class="input" id="trigger-event" style="max-width:200px">
            ${TRIGGER_EVENT_KEYS.map((e) => `<option value="${e}" ${state.triggerDraft.event === e ? 'selected' : ''}>${EVENT_LABELS[e]}</option>`).join('')}
          </select>
          <button class="btn btn-primary" id="create-trigger-btn">${t('createTrigger')}</button>
        </div>
        ${state.triggers.length === 0 ? `<div class="empty-state">${t('noTriggers')}</div>` : state.triggers.map((tr) => `
          <div class="file-row">
            <div><span class="badge">⚡ ${EVENT_LABELS[tr.event] || tr.event}</span>
              <strong>${esc(tr.workflow_name || ('#' + tr.workflow_id))}</strong>
            </div>
            <div><button class="btn btn-sm btn-danger" data-delete-trigger="${tr.id}">${t('deleteTrigger')}</button></div>
          </div>`).join('')}
        <h4 style="margin-top:16px">${t('schedules')}</h4>
        <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-bottom:12px">${t('schedulesHint')}</div>
        <div class="chat-input-row" style="flex-wrap:wrap">
          <select class="input" id="schedule-workflow" style="max-width:220px">
            <option value="">${t('scheduleWorkflow')}</option>
            ${state.workflows.map((w) => `<option value="${w.id}" ${String(state.scheduleDraft.workflowId) === String(w.id) ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}
          </select>
          <select class="input" id="schedule-interval" style="max-width:200px">
            ${INTERVAL_OPTIONS.map((o) => `<option value="${o.value}" ${Number(state.scheduleDraft.intervalMinutes) === o.value ? 'selected' : ''}>${t(o.key)}</option>`).join('')}
          </select>
          <button class="btn btn-primary" id="create-schedule-btn">${t('createSchedule')}</button>
        </div>
        ${state.schedules.length === 0 ? `<div class="empty-state">${t('noSchedules')}</div>` : state.schedules.map((s) => {
          const intervalLabel = t((INTERVAL_OPTIONS.find((o) => o.value === s.interval_minutes) || { key: 'interval1h' }).key);
          return `
          <div class="file-row">
            <div><span class="badge">${s.enabled ? '⏰' : '⏸'} ${intervalLabel}${s.enabled ? '' : ' · ' + t('schedulePaused')}</span>
              <strong>${esc(s.workflow_name || ('#' + s.workflow_id))}</strong>
              <div class="meta" style="color:var(--text-muted);font-size:.78rem">${t('nextRun')}: ${esc(s.next_run_at)} · ${t('lastRun')}: ${s.last_run_at ? esc(s.last_run_at) : t('neverRun')}</div>
            </div>
            <div>${s.enabled
              ? `<button class="btn btn-sm" data-disable-schedule="${s.id}">${t('disableSchedule')}</button>`
              : `<button class="btn btn-sm btn-primary" data-enable-schedule="${s.id}">${t('enableSchedule')}</button>`}
              <button class="btn btn-sm btn-danger" data-delete-schedule="${s.id}">${t('deleteSchedule')}</button></div>
          </div>`;
        }).join('')}
      </div>`;
    }
    case 'files': {
      await loadFiles();
      return `
      <div class="card">
        <h3>${t('files')}</h3>
        <div style="margin:var(--space-4) 0">
          <input type="file" id="file-input" class="input" />
          <button class="btn btn-primary" id="upload-btn" style="margin-top:8px">${t('uploadFile')}</button>
        </div>
        <div id="files-list">
          ${state.files.length === 0 ? `<div class="empty-state">—</div>` : state.files.map((f) => `
            <div class="file-row">
              <div><strong>${esc(f.name)}</strong> <span class="badge">${esc(f.mime)}</span>
                <div class="meta" style="color:var(--text-muted);font-size:.78rem">
                  ${(f.size / 1024).toFixed(1)} KB • ${f.extracted_chars > 0 ? t('textExtracted') : t('noTextExtracted')}
                </div>
              </div>
              <button class="btn btn-sm btn-danger" data-del-file="${f.id}">${t('deleteFile')}</button>
            </div>`).join('')}
        </div>
      </div>`;
    }
    case 'memory': {
      await loadMemory();
      return `
      <div class="card">
        <h3>${t('memory')}</h3>
        <div class="grid" style="grid-template-columns:1fr 2fr auto;gap:8px;margin:var(--space-4) 0">
          <select class="input" id="memory-kind">
            ${Object.entries(t('kinds')).map(([k, label]) => `<option value="${k}">${label}</option>`).join('')}
          </select>
          <input class="input" id="memory-key" placeholder="${t('memoryKey')}" />
          <button class="btn btn-primary" id="add-memory-btn" style="grid-column:1/-1">${t('addMemory')}</button>
        </div>
        <textarea class="input" id="memory-value" placeholder="${t('memoryValue')}" style="margin-bottom:8px"></textarea>
        <div id="memory-list">
          ${state.memory.length === 0 ? `<div class="empty-state">—</div>` : state.memory.map((m) => `
            <div class="memory-row">
              <div>
                <span class="badge">${t('kinds')[m.kind] || m.kind}</span>
                <strong>${esc(m.key)}</strong>
                <div style="white-space:pre-wrap">${esc(m.value)}</div>
              </div>
              <button class="btn btn-sm btn-danger" data-del-memory="${m.id}">${t('deleteFile')}</button>
            </div>`).join('')}
        </div>
      </div>`;
    }
    case 'artifacts': {
      await loadArtifacts();
      return `
      <div class="card">
        <h3>${t('search')}</h3>
        <div class="chat-input-row" style="margin:var(--space-4) 0">
          <input class="input" id="search-input" placeholder="${t('searchPlaceholder')}" />
          <button class="btn btn-primary" id="search-btn">${t('doSearch')}</button>
        </div>
        <div id="search-results">
          ${state.searchResults === null ? '' : (state.searchResults.length === 0
            ? `<div class="empty-state">${t('noSearchResults')}</div>`
            : state.searchResults.map((h) => `
              <div class="file-row">
                <div>
                  <span class="badge">${h.kind === 'file' ? t('searchInFiles') : t('searchInMemory')}</span>
                  <strong>${esc(h.title)}</strong>
                  <div class="meta" style="color:var(--text-muted);font-size:.78rem;white-space:pre-wrap">${esc(h.snippet)}</div>
                </div>
              </div>`).join(''))}
        </div>
        <h3 style="margin-top:var(--space-4)">${t('artifacts')}</h3>
        <div id="artifacts-list">
          ${state.artifacts.length === 0 ? `<div class="empty-state">${t('noArtifacts')}</div>` : state.artifacts.map((a) => `
            <div class="file-row">
              <div>
                <strong>${esc(a.name)}</strong>
                <span class="badge">${t('version')} ${a.version}</span>
                <span class="badge">${esc(a.kind)}</span>
                <div class="meta" style="color:var(--text-muted);font-size:.78rem">${esc(a.updated_at.slice(0, 16).replace('T', ' '))}</div>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end">
                <a class="btn btn-sm" href="${API.fileUrl(`/api/artifacts/${a.id}/download`)}">${t('download')}</a>
                <a class="btn btn-sm" href="${API.fileUrl(`/api/artifacts/${a.id}/export/docx`)}">DOCX</a>
                <a class="btn btn-sm" href="${API.fileUrl(`/api/artifacts/${a.id}/export/pdf`)}">PDF</a>
                <a class="btn btn-sm" href="${API.fileUrl(`/api/artifacts/${a.id}/export/xlsx`)}">XLSX</a>
                <button class="btn btn-sm" data-new-version="${a.id}">${t('newVersion')}</button>
                <button class="btn btn-sm btn-danger" data-del-artifact="${a.id}">${t('deleteFile')}</button>
              </div>
            </div>`).join('')}
        </div>
      </div>`;
    }
    case 'history': {
      const convs = state.conversations;
      return `
      <div class="card">
        <h3>${t('history')}</h3>
        ${convs.length === 0 ? `<div class="empty-state">—</div>` : convs.map((c) => `
          <div class="file-row">
            <div><strong>${esc(c.title)}</strong><div class="meta" style="color:var(--text-muted);font-size:.78rem">${esc(c.created_at.slice(0, 16).replace('T', ' '))}</div></div>
            <button class="btn btn-sm" data-conv="${c.id}">${t('open')}</button>
          </div>`).join('')}
        <button class="btn" id="back-chat-btn" style="margin-top:12px">${t('chat')}</button>
      </div>`;
    }
    case 'usage':
      return usageHtml();
    default:
      return '';
  }
}

function renderMsg(m) {
  const meta = m.role === 'assistant' && m.model
    ? `<div class="msg-meta">${esc(m.model)} • ${t('costLabel')}: ${Number(m.cost_credits || 0).toFixed(3)} • ${Number(m.latency_ms || 0)}ms${m.task_kind ? ' • ' + esc(m.task_kind) : ''}</div>`
    : '';
  const saveBtn = m.role === 'assistant' && m.id
    ? `<button class="btn btn-sm" data-save-artifact="${m.id}" style="margin-top:6px">${t('saveArtifact')}</button>`
    : '';
  return `<div class="msg ${m.role}">${esc(m.content)}${meta}${saveBtn}</div>`;
}

/* ---------- data loading ---------- */

async function loadProjects() {
  const data = await API.get('/api/projects');
  state.projects = data.projects || [];
}

async function loadConversations() {
  if (!state.project) return;
  const data = await API.get(`/api/projects/${state.project.id}/conversations`);
  state.conversations = data.conversations || [];
}

async function loadMemory() {
  if (!state.project) return;
  const data = await API.get(`/api/projects/${state.project.id}/memory`);
  state.memory = data.memory || [];
}

async function loadFiles() {
  if (!state.project) return;
  const data = await API.get(`/api/projects/${state.project.id}/files`);
  state.files = data.files || [];
}

async function loadArtifacts() {
  if (!state.project) return;
  const data = await API.get(`/api/projects/${state.project.id}/artifacts`);
  state.artifacts = data.artifacts || [];
}

async function loadImages() {
  if (!state.project) return;
  const data = await API.get(`/api/projects/${state.project.id}/images`);
  state.images = data.images || [];
}

async function loadBranding() {
  if (!state.project) return;
  const data = await API.get(`/api/projects/${state.project.id}/branding`);
  state.branding = data.kit || null;
}

async function loadDecks() {
  if (!state.project) return;
  const data = await API.get(`/api/projects/${state.project.id}/decks`);
  state.decks = data.decks || [];
}

async function loadDeckTemplates() {
  if (state.deckTemplates.length) return;
  const data = await API.get('/api/deck-templates');
  state.deckTemplates = data.templates || [];
}

async function loadModels() {
  if (state.models.length) return;
  const data = await API.get('/api/models');
  state.models = data.models || [];
}

async function openProject(id) {
  state.project = state.projects.find((p) => p.id === Number(id));
  state.tab = 'chat';
  state.messages = [];
  state.conversationId = null;
  state.searchResults = null;
  state.gitStatus = null;
  state.commits = [];
  state.commitDetail = null;
  state.gitMessage = '';
  state.agents = [];
  state.agentRuns = [];
  state.agentRunDetail = null;
  state.workflows = [];
  state.workflowRuns = [];
  state.workflowRunDetail = null;
  state.workflowDraft = { name: '', description: '', maxCredits: 1, requireApproval: false, steps: [] };
  state.triggers = [];
  state.triggerDraft = { workflowId: '', event: 'file_uploaded' };
  state.schedules = [];
  state.scheduleDraft = { workflowId: '', intervalMinutes: 60 };
  await loadConversations();
  render();
}

async function openConversation(id) {
  const data = await API.get(`/api/conversations/${id}`);
  state.conversationId = data.conversation.id;
  state.tab = 'chat';
  state.project = state.projects.find((p) => p.id === data.conversation.project_id) || state.project;
  state.messages = data.messages;
  render();
}

/* ---------- actions ---------- */

async function sendMessage() {
  const input = document.getElementById('chat-input');
  const box = document.getElementById('messages');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';

  const userMsg = { role: 'user', content: text };
  if (box.querySelector('.empty-state')) box.innerHTML = '';
  box.insertAdjacentHTML('beforeend', renderMsg(userMsg));
  const pending = document.createElement('div');
  pending.className = 'loading';
  pending.textContent = t('thinking');
  box.insertAdjacentElement('beforeend', pending);
  box.scrollTop = box.scrollHeight;

  try {
    const endpoint = state.project && state.tab === 'chat'
      ? `/api/projects/${state.project.id}/chat`
      : '/api/chat';
    const body = { message: text };
    if (state.conversationId) body.conversationId = state.conversationId;
    const fileInput = document.getElementById('file-input');
    if (fileInput && fileInput.dataset.selectedIds) body.fileIds = JSON.parse(fileInput.dataset.selectedIds);

    const result = await API.post(endpoint, body);
    state.conversationId = result.conversationId;
    pending.remove();
    box.insertAdjacentHTML('beforeend', `
      <div class="msg assistant">${esc(result.completion.text)}
        <div class="msg-meta">
          ${t('modelLabel')}: ${esc(result.completion.model)} • ${t('taskLabel')}: ${esc(result.plan.taskKind)} •
          ${t('costLabel')}: ${result.completion.costCredits.toFixed(3)} • ${t('latencyLabel')}: ${result.completion.latencyMs}ms
        </div>
        <div class="plan-box">
          <strong>${t('planLabel')}:</strong>
          <ol style="margin:4px 18px 4px 0;padding-inline-start:18px">${result.plan.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>
          ${result.plan.contextSources.length ? `<div>${t('validationLabel')}: ${result.plan.contextSources.map(esc).join(' • ')}</div>` : ''}
          ${result.validation.warnings.length ? `<div style="color:var(--warning)">⚠ ${result.validation.warnings.map(esc).join(' | ')}</div>` : ''}
        </div>
        <button class="btn btn-sm" data-save-artifact="${result.messageId}" style="margin-top:6px">${t('saveArtifact')}</button>
      </div>`);
    box.scrollTop = box.scrollHeight;
    if (state.user) {
      state.user.credits -= result.completion.costCredits;
      const badge = document.querySelector('.topbar .badge');
      if (badge) badge.textContent = `${state.user.credits.toFixed(1)} ${t('credits')}`;
    }
    if (state.project) loadConversations();
  } catch (err) {
    pending.remove();
    box.insertAdjacentHTML('beforeend', `<div class="error-text">${esc(err.message)}</div>`);
  }
}

async function saveArtifact(messageId) {
  const name = prompt(t('artifactName'));
  if (!name) return;
  try {
    await API.post(`/api/messages/${messageId}/artifact`, { name, kind: 'document' });
    toast(t('toastSaved'));
  } catch (err) {
    toast(err.message || t('toastError'));
  }
}

async function newArtifactVersion(artifactId) {
  const content = prompt(t('newVersion'));
  if (content === null) return;
  const note = prompt(t('versionNote')) || '';
  try {
    await API.post(`/api/artifacts/${artifactId}/versions`, { content, note });
    toast(t('toastSaved'));
    render();
  } catch (err) {
    toast(err.message || t('toastError'));
  }
}

async function runSearch() {
  const input = document.getElementById('search-input');
  const q = (input?.value || '').trim();
  if (!q || !state.project) return;
  try {
    const data = await API.get(`/api/projects/${state.project.id}/search?q=${encodeURIComponent(q)}`);
    state.searchResults = data.hits || [];
    render();
    const again = document.getElementById('search-input');
    if (again) again.value = q;
  } catch (err) {
    toast(err.message || t('toastError'));
  }
}

async function uploadFile() {
  const fileInput = document.getElementById('file-input');
  const file = fileInput.files[0];
  if (!file) { toast(t('toastError')); return; }
  const buf = await file.arrayBuffer();
  let binary = '';
  const bytes = new Uint8Array(buf);
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  const b64 = btoa(binary);
  const data = await API.post(`/api/projects/${state.project.id}/files`, {
    name: file.name, mime: file.type || 'application/octet-stream', contentBase64: b64,
  });
  toast(t('toastSaved'));
  render();
}

async function generateImage() {
  const promptEl = document.getElementById('image-prompt');
  const sizeEl = document.getElementById('image-size');
  const btn = document.getElementById('generate-image-btn');
  const prompt = promptEl.value.trim();
  if (!prompt) { toast(t('toastError')); return; }
  btn.disabled = true;
  btn.textContent = t('generatingImage');
  try {
    const data = await API.post(`/api/projects/${state.project.id}/images`, {
      prompt, size: sizeEl.value,
    });
    state.images.unshift(data.artifact);
    toast(t('toastSaved'));
    render();
  } catch (err) {
    toast(err.message || t('toastError'));
    btn.disabled = false;
    btn.textContent = t('generateImage');
  }
}

/* Image editing (tranche 4): non-destructive — the edit produces a new
   image artifact; the source stays untouched in the gallery. */
async function applyEditImage(artifactId) {
  const promptEl = document.getElementById('edit-image-prompt');
  const btn = document.getElementById('apply-edit-btn');
  const prompt = promptEl ? promptEl.value.trim() : '';
  if (!prompt || !state.project) { toast(t('toastError')); return; }
  if (btn) { btn.disabled = true; btn.textContent = t('editingImage'); }
  try {
    const data = await API.post(`/api/projects/${state.project.id}/images/${artifactId}/edit`, { prompt });
    state.editingImageId = null;
    state.images.unshift(data.artifact);
    toast(t('toastSaved'));
    render();
  } catch (err) {
    toast(err.message || t('toastError'));
    if (btn) { btn.disabled = false; btn.textContent = t('applyEdit'); }
  }
}

/* Development Studio (tranche 1): run a snippet in the isolated sandbox.
   Runs are transient on the server; the client keeps the last report and
   the editor content in state so re-renders don't lose work. */
async function runCode() {
  const codeEl = document.getElementById('code-input');
  const btn = document.getElementById('run-code-btn');
  const code = codeEl ? codeEl.value : '';
  state.codeInput = code;
  if (!code.trim() || !state.project) { toast(t('toastError')); return; }
  if (btn) { btn.disabled = true; btn.textContent = t('runningCode'); }
  try {
    state.codeRun = await API.post(`/api/projects/${state.project.id}/code/run`, { code });
    toast(state.codeRun.ok ? t('toastSaved') : t('toastError'));
  } catch (err) {
    toast(err.message || t('toastError'));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = t('runCode'); }
    render();
  }
}

/* Development Studio (tranche 2): model-driven analysis of the project's
   uploaded files. The last report and the focus box live in state so
   re-renders don't lose work; past analyses load from the server. */
async function loadAnalyses() {
  if (!state.project) return;
  const data = await API.get(`/api/projects/${state.project.id}/analyses`);
  state.analyses = data.analyses || [];
}

async function runAnalysis() {
  const focusEl = document.getElementById('analysis-focus');
  const btn = document.getElementById('analyze-btn');
  const focus = focusEl ? focusEl.value.trim() : '';
  if (focusEl) state.analysisFocus = focusEl.value;
  if (!state.project) { toast(t('toastError')); return; }
  if (btn) { btn.disabled = true; btn.textContent = t('runningAnalysis'); }
  try {
    const data = await API.post(`/api/projects/${state.project.id}/analyze`, { focus });
    state.analysisResult = { analysis: data.analysis, context: data.context };
    state.analyses.unshift({ id: data.artifact.id, name: data.artifact.name, version: 1, created_at: data.artifact.createdAt, updated_at: data.artifact.createdAt });
    toast(t('toastSaved'));
  } catch (err) {
    toast(err.message || t('toastError'));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = t('runAnalysis'); }
    render();
  }
}

async function viewAnalysis(id) {
  try {
    const data = await API.get(`/api/artifacts/${id}`);
    const content = typeof data.content === 'string' ? data.content : '';
    const analysis = JSON.parse(content);
    state.analysisResult = {
      analysis,
      context: analysis.files
        ? { totalFiles: analysis.files.total, includedFiles: analysis.files.included, truncatedFiles: analysis.files.truncated, skippedFiles: analysis.files.skipped }
        : null,
    };
    render();
  } catch (err) {
    toast(err.message || t('toastError'));
  }
}

/* Development Studio (tranche 3): model-driven test generation. Generated
   cases run in the sandbox server-side; the last report rides state so
   re-renders keep it, and past suites load from the server. */
async function loadTestSuites() {
  if (!state.project) return;
  const data = await API.get(`/api/projects/${state.project.id}/tests`);
  state.testSuites = data.suites || [];
}

async function generateTests() {
  const targetEl = document.getElementById('testgen-target');
  const btn = document.getElementById('generate-tests-btn');
  const target = targetEl ? targetEl.value : '';
  if (!state.project) { toast(t('toastError')); return; }
  if (btn) { btn.disabled = true; btn.textContent = t('generatingTests'); }
  try {
    const data = await API.post(`/api/projects/${state.project.id}/tests/generate`, { target: target || undefined });
    state.testgenResult = { suite: data.suite, context: data.context, execution: data.execution };
    state.testSuites.unshift({ id: data.artifact.id, name: data.artifact.name, version: 1, created_at: data.artifact.createdAt, updated_at: data.artifact.createdAt });
    toast(t('toastSaved'));
  } catch (err) {
    toast(err.message || t('toastError'));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = t('generateTests'); }
    render();
  }
}

async function viewTestSuite(id) {
  try {
    const data = await API.get(`/api/artifacts/${id}`);
    const content = typeof data.content === 'string' ? data.content : '';
    const suite = JSON.parse(content);
    state.testgenResult = {
      suite,
      context: suite.files
        ? { totalFiles: suite.files.total, includedFiles: suite.files.included, truncatedFiles: suite.files.truncated, skippedFiles: suite.files.skipped }
        : null,
      execution: suite.cases
        ? { casesRun: suite.cases.length, casesOk: suite.cases.filter((c) => c.outcome && c.outcome.ok).length, casesFailed: suite.cases.filter((c) => c.outcome && !c.outcome.ok).length }
        : null,
    };
    render();
  } catch (err) {
    toast(err.message || t('toastError'));
  }
}

/* Development Studio (tranche 4): the review agent — a single-pass model
   review with a perspective mandate. Quotes in findings are verified
   server-side; unverified citations render flagged, never trusted. */
async function loadReviews() {
  if (!state.project) return;
  const data = await API.get(`/api/projects/${state.project.id}/reviews`);
  state.reviews = data.reviews || [];
}

async function runReview() {
  const targetEl = document.getElementById('review-target');
  const perspectiveEl = document.getElementById('review-perspective');
  const btn = document.getElementById('run-review-btn');
  const target = targetEl ? targetEl.value : '';
  const perspective = perspectiveEl ? perspectiveEl.value : 'general';
  if (!state.project) { toast(t('toastError')); return; }
  if (btn) { btn.disabled = true; btn.textContent = t('runningReview'); }
  try {
    const data = await API.post(`/api/projects/${state.project.id}/review`, {
      target: target || undefined, perspective,
    });
    state.reviewResult = { review: data.review, context: data.context, verification: data.verification };
    state.reviews.unshift({ id: data.artifact.id, name: data.artifact.name, version: 1, created_at: data.artifact.createdAt, updated_at: data.artifact.createdAt });
    toast(t('toastSaved'));
  } catch (err) {
    toast(err.message || t('toastError'));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = t('runReview'); }
    render();
  }
}

/* ---------- git snapshot history (Development Studio, tranche 5) ---------- */

async function loadGitStatus() {
  if (!state.project) return;
  const data = await API.get(`/api/projects/${state.project.id}/git/status`);
  state.gitStatus = data;
}

async function loadCommits() {
  if (!state.project) return;
  const data = await API.get(`/api/projects/${state.project.id}/commits`);
  state.commits = data.commits || [];
}

async function createCommit() {
  const btn = document.getElementById('git-commit-btn');
  if (!state.project) { toast(t('toastError')); return; }
  if (btn) { btn.disabled = true; btn.textContent = t('gitCommitting'); }
  try {
    await API.post(`/api/projects/${state.project.id}/commits`, { message: state.gitMessage });
    state.gitMessage = '';
    state.commitDetail = null;
    toast(t('toastSaved'));
  } catch (err) {
    toast(err.message || t('toastError'));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = t('gitCommit'); }
    render();
  }
}

async function viewCommit(id) {
  try {
    state.commitDetail = await API.get(`/api/projects/${state.project.id}/commits/${id}`);
    render();
  } catch (err) {
    toast(err.message || t('toastError'));
  }
}

async function restoreCommit(id) {
  const btn = document.querySelector(`[data-restore-commit="${id}"]`);
  if (btn) { btn.disabled = true; btn.textContent = t('gitRestoring'); }
  try {
    await API.post(`/api/projects/${state.project.id}/commits/${id}/restore`, {});
    toast(t('gitRestoredNote'));
  } catch (err) {
    toast(err.message || t('toastError'));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = t('gitRestore'); }
    render();
  }
}

/* ---------- agents (Phase 6, tranche 1) ---------- */

async function loadAgents() {
  if (!state.project) return;
  const data = await API.get(`/api/projects/${state.project.id}/agents`);
  state.agents = data.agents || [];
}

async function createAgentAction() {
  const btn = document.getElementById('create-agent-btn');
  if (!state.project) { toast(t('toastError')); return; }
  const name = (document.getElementById('agent-name')?.value || '').trim();
  const goal = (document.getElementById('agent-goal')?.value || '').trim();
  const maxSteps = Number(document.getElementById('agent-max-steps')?.value || 4);
  const maxCredits = Number(document.getElementById('agent-max-credits')?.value ?? 1);
  const requireApproval = Boolean(document.getElementById('agent-approval')?.checked);
  const tools = [...document.querySelectorAll('[data-agent-tool]:checked')].map((el) => el.dataset.agentTool);
  if (btn) { btn.disabled = true; btn.textContent = t('creatingAgent'); }
  try {
    await API.post(`/api/projects/${state.project.id}/agents`, { name, goal, tools, maxSteps, maxCredits, requireApproval });
    toast(t('toastSaved'));
  } catch (err) {
    toast(err.message || t('toastError'));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = t('createAgent'); }
    render();
  }
}

async function runAgent(id) {
  const btn = document.querySelector(`[data-run-agent="${id}"]`);
  if (btn) { btn.disabled = true; btn.textContent = t('runningAgent'); }
  try {
    const data = await API.post(`/api/projects/${state.project.id}/agents/${id}/runs`, {});
    state.agentRunDetail = { run: data.run, steps: [] };
    if (data.run.status === 'pending_approval') {
      toast(t('runStatusPending'));
    } else {
      toast(`${data.run.status}${data.run.reason ? ' — ' + data.run.reason : ''}`);
      state.agentRunDetail = await API.get(`/api/agent-runs/${data.run.id}`);
    }
  } catch (err) {
    toast(err.message || t('toastError'));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = t('runAgent'); }
    render();
  }
}

async function viewAgentRuns(id) {
  try {
    const data = await API.get(`/api/agents/${id}/runs`);
    state.agentRuns = data.runs || [];
    // Show the newest run's steps inline for transparency.
    if (state.agentRuns.length > 0) {
      state.agentRunDetail = await API.get(`/api/agent-runs/${state.agentRuns[0].id}`);
    }
    render();
  } catch (err) {
    toast(err.message || t('toastError'));
  }
}

async function approveAgentRunAction(id) {
  const btn = document.querySelector(`[data-approve-run="${id}"]`);
  if (btn) { btn.disabled = true; btn.textContent = t('runningAgent'); }
  try {
    const data = await API.post(`/api/agent-runs/${id}/approve`, {});
    state.agentRunDetail = await API.get(`/api/agent-runs/${id}`);
    toast(`${data.run.status}${data.run.reason ? ' — ' + data.run.reason : ''}`);
  } catch (err) {
    toast(err.message || t('toastError'));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = t('runApprove'); }
    render();
  }
}

async function rejectAgentRunAction(id) {
  try {
    await API.post(`/api/agent-runs/${id}/reject`, {});
    state.agentRunDetail = await API.get(`/api/agent-runs/${id}`);
    toast(t('runStatusRejected'));
  } catch (err) {
    toast(err.message || t('toastError'));
  } finally {
    render();
  }
}

/* ---------- workflows (Phase 6, tranche 2) ---------- */

async function loadWorkflows() {
  if (!state.project) return;
  const data = await API.get(`/api/projects/${state.project.id}/workflows`);
  state.workflows = data.workflows || [];
}

function addWorkflowStep() {
  state.workflowDraft.steps.push({ tool: 'analysis', input: {} });
  render();
}

function removeWorkflowStep(idx) {
  state.workflowDraft.steps.splice(idx, 1);
  render();
}

function setWorkflowStepTool(idx, tool) {
  state.workflowDraft.steps[idx] = { tool, input: {} };
  render();
}

async function createWorkflowAction() {
  const btn = document.getElementById('create-workflow-btn');
  if (!state.project) { toast(t('toastError')); return; }
  const wf = state.workflowDraft;
  if (btn) { btn.disabled = true; btn.textContent = t('creatingWorkflow'); }
  try {
    await API.post(`/api/projects/${state.project.id}/workflows`, {
      name: wf.name,
      description: wf.description,
      steps: wf.steps,
      maxCredits: wf.maxCredits,
      requireApproval: wf.requireApproval,
    });
    toast(t('toastSaved'));
    state.workflowDraft = { name: '', description: '', maxCredits: 1, requireApproval: false, steps: [] };
  } catch (err) {
    toast(err.message || t('toastError'));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = t('createWorkflow'); }
    render();
  }
}

async function runWorkflow(id) {
  const btn = document.querySelector(`[data-run-workflow="${id}"]`);
  if (btn) { btn.disabled = true; btn.textContent = t('runningWorkflow'); }
  try {
    const data = await API.post(`/api/projects/${state.project.id}/workflows/${id}/runs`, {});
    state.workflowRunDetail = { run: data.run, steps: [] };
    if (data.run.status === 'pending_approval') {
      toast(t('runStatusPending'));
    } else {
      toast(`${data.run.status}${data.run.reason ? ' — ' + data.run.reason : ''}`);
      state.workflowRunDetail = await API.get(`/api/workflow-runs/${data.run.id}`);
    }
  } catch (err) {
    toast(err.message || t('toastError'));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = t('runWorkflow'); }
    render();
  }
}

async function viewWorkflowRuns(id) {
  try {
    const data = await API.get(`/api/workflows/${id}/runs`);
    state.workflowRuns = data.runs || [];
    // Show the newest run's steps inline for transparency.
    if (state.workflowRuns.length > 0) {
      state.workflowRunDetail = await API.get(`/api/workflow-runs/${state.workflowRuns[0].id}`);
    }
    render();
  } catch (err) {
    toast(err.message || t('toastError'));
  }
}

async function approveWorkflowRunAction(id) {
  const btn = document.querySelector(`[data-wf-approve-run="${id}"]`);
  if (btn) { btn.disabled = true; btn.textContent = t('runningWorkflow'); }
  try {
    const data = await API.post(`/api/workflow-runs/${id}/approve`, {});
    state.workflowRunDetail = await API.get(`/api/workflow-runs/${id}`);
    toast(`${data.run.status}${data.run.reason ? ' — ' + data.run.reason : ''}`);
  } catch (err) {
    toast(err.message || t('toastError'));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = t('runApprove'); }
    render();
  }
}

async function rejectWorkflowRunAction(id) {
  try {
    await API.post(`/api/workflow-runs/${id}/reject`, {});
    state.workflowRunDetail = await API.get(`/api/workflow-runs/${id}`);
    toast(t('runStatusRejected'));
  } catch (err) {
    toast(err.message || t('toastError'));
  } finally {
    render();
  }
}

/* ---------- workflow triggers (Phase 6, tranche 3) ---------- */

async function loadTriggers() {
  if (!state.project) return;
  const data = await API.get(`/api/projects/${state.project.id}/triggers`);
  state.triggers = data.triggers || [];
}

async function createTriggerAction() {
  const btn = document.getElementById('create-trigger-btn');
  if (!state.project) { toast(t('toastError')); return; }
  const workflowId = Number(state.triggerDraft.workflowId);
  if (!workflowId) { toast(t('triggerWorkflow')); return; }
  if (btn) { btn.disabled = true; btn.textContent = t('creatingTrigger'); }
  try {
    await API.post(`/api/projects/${state.project.id}/triggers`, {
      workflowId,
      event: state.triggerDraft.event,
    });
    toast(t('toastSaved'));
  } catch (err) {
    toast(err.message || t('toastError'));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = t('createTrigger'); }
    render();
  }
}

async function deleteTriggerAction(id) {
  try {
    await API.del(`/api/projects/${state.project.id}/triggers/${id}`);
    toast(t('toastSaved'));
  } catch (err) {
    toast(err.message || t('toastError'));
  } finally {
    render();
  }
}

/* ---------- scheduled tasks (Phase 6, tranche 4) ---------- */

async function loadSchedules() {
  if (!state.project) return;
  const data = await API.get(`/api/projects/${state.project.id}/schedules`);
  state.schedules = data.schedules || [];
}

async function createScheduleAction() {
  const btn = document.getElementById('create-schedule-btn');
  if (!state.project) { toast(t('toastError')); return; }
  const workflowId = Number(state.scheduleDraft.workflowId);
  if (!workflowId) { toast(t('scheduleWorkflow')); return; }
  if (btn) { btn.disabled = true; btn.textContent = t('creatingSchedule'); }
  try {
    await API.post(`/api/projects/${state.project.id}/schedules`, {
      workflowId,
      intervalMinutes: Number(state.scheduleDraft.intervalMinutes) || 60,
    });
    toast(t('toastSaved'));
  } catch (err) {
    toast(err.message || t('toastError'));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = t('createSchedule'); }
    render();
  }
}

async function deleteScheduleAction(id) {
  try {
    await API.del(`/api/projects/${state.project.id}/schedules/${id}`);
    toast(t('toastSaved'));
  } catch (err) {
    toast(err.message || t('toastError'));
  } finally {
    render();
  }
}

async function toggleScheduleAction(id, enable) {
  try {
    await API.post(`/api/projects/${state.project.id}/schedules/${id}/${enable ? 'enable' : 'disable'}`, {});
    toast(t('toastSaved'));
  } catch (err) {
    toast(err.message || t('toastError'));
  } finally {
    render();
  }
}

async function viewReview(id) {
  try {
    const data = await API.get(`/api/artifacts/${id}`);
    const content = typeof data.content === 'string' ? data.content : '';
    const review = JSON.parse(content);
    state.reviewResult = {
      review,
      context: review.files
        ? { totalFiles: review.files.total, includedFiles: review.files.included, truncatedFiles: review.files.truncated, skippedFiles: review.files.skipped }
        : null,
      verification: review.findings
        ? { findingsTotal: review.findings.length, quotesVerified: review.findings.filter((f) => f.quoteVerified).length, quotesUnverified: review.findings.filter((f) => !f.quoteVerified).length }
        : null,
    };
    render();
  } catch (err) {
    toast(err.message || t('toastError'));
  }
}

async function generateDeck() {
  const topicEl = document.getElementById('deck-topic');
  const templateEl = document.getElementById('deck-template');
  const btn = document.getElementById('generate-deck-btn');
  const topic = topicEl.value.trim();
  if (!topic || !state.project) { toast(t('toastError')); return; }
  btn.disabled = true;
  btn.textContent = t('generatingDeck');
  try {
    const data = await API.post(`/api/projects/${state.project.id}/decks`, {
      templateId: templateEl.value, topic,
    });
    state.decks.unshift({
      id: data.artifact.id,
      name: data.artifact.name,
      kind: 'deck',
      version: data.artifact.version,
      updated_at: data.artifact.createdAt,
    });
    toast(t('toastSaved'));
    render();
  } catch (err) {
    const msg = String(err.message || '');
    toast(msg.includes('template') || msg.includes('502') ? t('deckFailed') : (msg || t('toastError')));
    btn.disabled = false;
    btn.textContent = t('generateDeck');
  }
}

function addBrandColorRow() {
  const wrap = document.getElementById('brand-colors');
  if (!wrap) return;
  const html = `
    <div class="brand-color-row" style="display:grid;grid-template-columns:1fr 140px 44px;gap:8px;margin-bottom:8px">
      <input class="input" data-color-name placeholder="${t('brandColorName')}" />
      <input class="input" data-color-hex value="#000000" placeholder="#RRGGBB" />
      <span class="badge" data-color-swatch style="background:#000000;width:100%;display:inline-block">&nbsp;</span>
    </div>`;
  wrap.insertAdjacentHTML('beforeend', html);
  const rows = wrap.querySelectorAll('.brand-color-row');
  const hexInput = rows[rows.length - 1].querySelector('[data-color-hex]');
  hexInput.addEventListener('input', () => {
    const sw = rows[rows.length - 1].querySelector('[data-color-swatch]');
    if (/^#[0-9a-fA-F]{6}$/.test(hexInput.value.trim())) sw.style.background = hexInput.value.trim();
  });
  hexInput.focus();
}

function addBrandAssetRow() {
  const wrap = document.getElementById('brand-assets');
  if (!wrap) return;
  wrap.insertAdjacentHTML('beforeend', `
    <div class="brand-asset-row" style="display:grid;grid-template-columns:1fr 130px 2fr;gap:8px;margin-bottom:8px">
      <input class="input" data-asset-name placeholder="${t('brandName')}" />
      <select class="input" data-asset-kind">
        ${['logo', 'image', 'icon'].map((k) => `<option value="${k}">${t('brandKinds')[k]}</option>`).join('')}
      </select>
      <select class="input" data-asset-file>
        <option value="">— ${t('assetFile')} —</option>
        ${state.files.map((f) => `<option value="${f.id}">${esc(f.name)}</option>`).join('')}
      </select>
    </div>`);
}

async function saveBranding() {
  const btn = document.getElementById('save-branding-btn');
  const colors = [...document.querySelectorAll('.brand-color-row')].map((row) => ({
    name: row.querySelector('[data-color-name]').value.trim(),
    hex: row.querySelector('[data-color-hex]').value.trim(),
  })).filter((c) => c.hex);
  const assets = [...document.querySelectorAll('.brand-asset-row')].map((row) => {
    const a = {
      name: row.querySelector('[data-asset-name]').value.trim(),
      kind: row.querySelector('[data-asset-kind]').value,
    };
    const fileId = row.querySelector('[data-asset-file]').value;
    if (fileId) a.fileId = Number(fileId);
    return a;
  }).filter((a) => a.name);
  btn.disabled = true;
  try {
    await API.request(`/api/projects/${state.project.id}/branding`, {
      method: 'PUT',
      body: JSON.stringify({
        name: document.getElementById('brand-name').value.trim(),
        colors,
        fonts: document.getElementById('brand-fonts').value.split(',').map((f) => f.trim()).filter(Boolean),
        tone: document.getElementById('brand-tone').value.trim(),
        assets,
      }),
    });
    toast(t('toastSaved'));
    await loadBranding();
    render();
  } catch (err) {
    toast(err.message || t('toastError'));
    btn.disabled = false;
  }
}

async function addMemory() {
  const kind = document.getElementById('memory-kind').value;
  const key = document.getElementById('memory-key').value.trim();
  const value = document.getElementById('memory-value').value.trim();
  if (!key || !value) { toast(t('toastError')); return; }
  await API.post(`/api/projects/${state.project.id}/memory`, { kind, key, value });
  toast(t('toastSaved'));
  render();
}

async function loadUsage() {
  const body = document.getElementById('usage-body');
  const loading = document.getElementById('usage-loading');
  try {
    const data = await API.get('/api/usage/summary');
    if (loading) loading.remove();
    const totalCalls = data.byProvider.reduce((a, r) => a + r.calls, 0);
    const totalTokens = data.byProvider.reduce((a, r) => a + (r.tokens_in + r.tokens_out), 0);
    body.innerHTML = `
      <div class="stat-cards">
        <div class="stat-card"><div class="value">${data.credits.toFixed(1)}</div><div class="label">${t('credits')}</div></div>
        <div class="stat-card"><div class="value">${totalCalls}</div><div class="label">${t('calls')}</div></div>
        <div class="stat-card"><div class="value">${totalTokens}</div><div class="label">${t('tokens')}</div></div>
      </div>
      ${data.byProvider.length === 0 ? '<div class="empty-state">—</div>' : `
      <table class="data">
        <thead><tr><th>Provider</th><th>Model</th><th>${t('calls')}</th><th>${t('tokens')}</th><th>${t('costLabel')}</th><th>${t('latencyLabel')}</th></tr></thead>
        <tbody>${data.byProvider.map((r) => `
          <tr><td>${esc(r.provider)}</td><td>${esc(r.model)}</td><td>${r.calls}</td>
          <td>${r.tokens_in + r.tokens_out}</td><td>${Number(r.cost_credits).toFixed(3)}</td><td>${Math.round(r.avg_latency_ms)}ms</td></tr>`).join('')}
        </tbody>
      </table>`}`;
  } catch (err) {
    if (loading) loading.textContent = err.message;
  }
}

/* ---------- integrations hub (Phase 6, tranche 5) ---------- */

async function loadIntegrations() {
  const body = document.getElementById('integrations-body');
  const loading = document.getElementById('integrations-loading');
  if (!body) return;
  try {
    const data = await API.get('/api/integrations');
    if (loading) loading.remove();
    const byProvider = {};
    (data.integrations || []).forEach((itg) => { byProvider[itg.provider_id] = itg; });
    body.innerHTML = `
      ${(data.providers || []).map((p) => {
        const itg = byProvider[p.id];
        return `
        <div class="file-row">
          <div>
            <strong>${esc(p.displayName)}</strong>
            ${!p.configured ? `<span class="badge" style="color:var(--text-muted)">${t('notConfigured')}</span>` : ''}
            ${itg ? (itg.status === 'connected'
              ? `<span class="badge" style="color:#7fbf7f">${t('connectedBadge')}</span>`
              : `<span class="badge" style="color:#d9a85f">${t('pendingBadge')}</span>`) : ''}
            ${itg && itg.connected_at ? `<div class="meta" style="color:var(--text-muted);font-size:.78rem">${esc(itg.connected_at.slice(0, 19).replace('T', ' '))} · ${esc(itg.scopes)}</div>` : ''}
          </div>
          <div style="display:flex;gap:6px">
            ${p.configured ? `<button class="btn btn-sm btn-primary" data-authorize-provider="${p.id}">${t('authorize')}</button>` : ''}
            ${itg ? `<button class="btn btn-sm btn-danger" data-revoke-integration="${itg.id}">${t('revokeIntegration')}</button>` : ''}
          </div>
        </div>`;
      }).join('')}
      ${state.lastAuthorizationUrl ? `
        <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-top:12px">${t('openAuthorization')}:</div>
        <div style="word-break:break-all;margin-top:6px"><a href="${esc(state.lastAuthorizationUrl)}" target="_blank" rel="noopener" style="direction:ltr;unicode-bidi:embed">${esc(state.lastAuthorizationUrl)}</a></div>` : ''}`;
    document.querySelectorAll('[data-authorize-provider]').forEach((b) => {
      b.onclick = async () => {
        b.disabled = true;
        b.textContent = t('authorizing');
        try {
          const res = await API.post(`/api/integrations/${b.dataset.authorizeProvider}/authorize`);
          state.lastAuthorizationUrl = res.authorizationUrl || '';
          toast(t('toastSaved'));
        } catch (err) {
          toast(err.message || t('toastError'));
        } finally {
          loadIntegrations();
        }
      };
    });
    document.querySelectorAll('[data-revoke-integration]').forEach((b) => {
      b.onclick = async () => {
        try {
          await API.del(`/api/integrations/${b.dataset.revokeIntegration}`);
          state.lastAuthorizationUrl = '';
          toast(t('toastSaved'));
        } catch (err) {
          toast(err.message || t('toastError'));
        } finally {
          loadIntegrations();
        }
      };
    });
  } catch (err) {
    if (loading) loading.textContent = err.message;
  }
}

/* ---------- teams (Phase 7, tranche 4 — read-only project sharing) ---------- */

async function loadTeams() {
  const body = document.getElementById('teams-body');
  const loading = document.getElementById('teams-loading');
  if (!body) return;
  try {
    if (state.sharedProjectId) { await renderSharedProject(body, loading); return; }
    if (state.teamId) { await renderTeamDetail(body, loading); return; }
    const data = await API.get('/api/teams');
    const teams = data.teams || [];
    if (loading) loading.remove();
    body.innerHTML = `
      <div style="margin-bottom:16px;padding:12px;border:1px solid var(--border,#333);border-radius:8px">
        <input class="input" id="new-team-name" placeholder="${t('teamName')}" style="width:48%;margin-inline-end:8px" />
        <input class="input" id="new-team-desc" placeholder="${t('teamDescription')}" style="width:38%;margin-inline-end:8px" />
        <button class="btn btn-primary btn-sm" id="create-team-btn">${t('createTeam')}</button>
      </div>
      ${teams.length === 0 ? `<div class="empty-state">${t('noTeams')}</div>` : teams.map((tm) => `
        <div class="file-row">
          <div>
            <strong>${esc(tm.name)}</strong>
            <span class="badge">${tm.myRole === 'owner' ? t('ownerRole') : t('memberRole')}</span>
            <div class="meta" style="color:var(--text-muted);font-size:.78rem">${esc(tm.description || '')}</div>
            <div class="meta" style="color:var(--text-muted);font-size:.78rem">${t('membersCount')}: ${tm.memberCount} · ${t('sharedCount')}: ${tm.sharedProjectCount}</div>
          </div>
          <div style="display:flex;gap:6px">
            <button class="btn btn-sm" data-open-team="${tm.id}">${t('open')}</button>
            ${tm.myRole === 'owner' ? `<button class="btn btn-sm btn-danger" data-delete-team="${tm.id}">${t('deleteTeam')}</button>` : `<button class="btn btn-sm btn-danger" data-leave-team="${tm.id}">${t('leaveTeam')}</button>`}
          </div>
        </div>`).join('')}`;
    const createBtn = document.getElementById('create-team-btn');
    if (createBtn) createBtn.onclick = async () => {
      const name = document.getElementById('new-team-name').value.trim();
      const description = document.getElementById('new-team-desc').value.trim();
      if (!name) { toast(t('teamNameRequired')); return; }
      try {
        await API.post('/api/teams', { name, description });
        toast(t('toastSaved'));
        loadTeams();
      } catch (err) { toast(err.message || t('toastError')); }
    };
    document.querySelectorAll('[data-open-team]').forEach((b) => {
      b.onclick = () => { state.teamId = b.dataset.openTeam; loadTeams(); };
    });
    document.querySelectorAll('[data-delete-team]').forEach((b) => {
      b.onclick = async () => {
        if (!confirm(t('confirmDeleteTeam'))) return;
        try {
          await API.del(`/api/teams/${b.dataset.deleteTeam}`);
          state.teamId = null;
          toast(t('toastSaved'));
          loadTeams();
        } catch (err) { toast(err.message || t('toastError')); }
      };
    });
    document.querySelectorAll('[data-leave-team]').forEach((b) => {
      b.onclick = async () => {
        try {
          await API.post(`/api/teams/${b.dataset.leaveTeam}/leave`);
          toast(t('toastSaved'));
          loadTeams();
        } catch (err) { toast(err.message || t('toastError')); }
      };
    });
  } catch (err) {
    if (loading) loading.textContent = err.message;
  }
}

async function renderTeamDetail(body, loading) {
  const team = await API.get(`/api/teams/${state.teamId}`);
  if (loading) loading.remove();
  const myId = state.user && state.user.id;
  body.innerHTML = `
    <div style="display:flex;gap:8px;align-items:center;margin-bottom:12px">
      <button class="btn btn-sm" id="back-to-teams">← ${t('back')}</button>
      <strong>${esc(team.name)}</strong>
      <span class="badge">${team.myRole === 'owner' ? t('ownerRole') : t('memberRole')}</span>
    </div>
    <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-bottom:12px">${esc(team.description || '')}</div>
    <h4>${t('members')}</h4>
    <table class="data">
      <thead><tr><th>ID</th><th>${t('email')}</th><th>${t('name')}</th><th>${t('role')}</th><th></th></tr></thead>
      <tbody>${team.members.map((m) => `
        <tr><td>${m.id}</td><td style="direction:ltr;unicode-bidi:embed">${esc(m.email)}</td><td>${esc(m.name)}</td>
        <td><span class="badge">${m.role === 'owner' ? t('ownerRole') : t('memberRole')}</span></td>
        <td>${team.myRole === 'owner' && m.role !== 'owner' ? `<button class="btn btn-sm btn-danger" data-remove-member="${m.id}">${t('removeMember')}</button>` : ''}</td></tr>`).join('')}
      </tbody>
    </table>
    ${team.myRole === 'owner' ? `
      <div style="display:flex;gap:8px;margin-top:8px">
        <input class="input" id="add-member-email" placeholder="${t('addMemberPlaceholder')}" style="width:45%" />
        <button class="btn btn-sm btn-primary" id="add-member-btn">${t('addMember')}</button>
      </div>` : ''}
    <h4 style="margin-top:20px">${t('sharedProjects')}</h4>
    ${team.sharedProjects.length === 0 ? `<div class="empty-state">${t('noSharedProjects')}</div>` : team.sharedProjects.map((pr) => `
      <div class="file-row">
        <div>
          <strong>${esc(pr.name)}</strong>
          <div class="meta" style="color:var(--text-muted);font-size:.78rem">${t('projectOwner')}: ${esc(pr.ownerEmail)}</div>
        </div>
        <div style="display:flex;gap:6px">
          <button class="btn btn-sm" data-view-shared="${pr.id}">${t('viewShared')}</button>
          ${pr.ownerId === myId ? `<button class="btn btn-sm btn-danger" data-unshare="${pr.id}">${t('unshare')}</button>` : ''}
        </div>
      </div>`).join('')}
    <div style="margin-top:12px">
      <h4>${t('shareProject')}</h4>
      <div style="display:flex;gap:8px">
        <select class="input" id="share-project-select" style="width:45%">
          ${(state.projects || []).map((pr) => `<option value="${pr.id}">${esc(pr.name)}</option>`).join('')}
        </select>
        <button class="btn btn-sm btn-primary" id="share-btn">${t('shareBtn')}</button>
      </div>
      <div class="meta" style="color:var(--text-muted);font-size:.78rem;margin-top:6px">${t('shareHint')}</div>
    </div>`;
  const backBtn = document.getElementById('back-to-teams');
  if (backBtn) backBtn.onclick = () => { state.teamId = null; loadTeams(); };
  const addBtn = document.getElementById('add-member-btn');
  if (addBtn) addBtn.onclick = async () => {
    const email = document.getElementById('add-member-email').value.trim();
    if (!email) { toast(t('addMemberPlaceholder')); return; }
    try {
      await API.post(`/api/teams/${state.teamId}/members`, { email });
      toast(t('toastSaved'));
      loadTeams();
    } catch (err) { toast(err.message || t('toastError')); }
  };
  document.querySelectorAll('[data-remove-member]').forEach((b) => {
    b.onclick = async () => {
      try {
        await API.del(`/api/teams/${state.teamId}/members/${b.dataset.removeMember}`);
        toast(t('toastSaved'));
        loadTeams();
      } catch (err) { toast(err.message || t('toastError')); }
    };
  });
  document.querySelectorAll('[data-unshare]').forEach((b) => {
    b.onclick = async () => {
      try {
        await API.del(`/api/projects/${b.dataset.unshare}/shares/${state.teamId}`);
        toast(t('toastSaved'));
        loadTeams();
      } catch (err) { toast(err.message || t('toastError')); }
    };
  });
  const shareBtn = document.getElementById('share-btn');
  if (shareBtn) shareBtn.onclick = async () => {
    const projectId = document.getElementById('share-project-select').value;
    if (!projectId) { toast(t('noProjects')); return; }
    try {
      await API.post(`/api/projects/${projectId}/shares`, { teamId: Number(state.teamId) });
      toast(t('toastSaved'));
      loadTeams();
    } catch (err) { toast(err.message || t('toastError')); }
  };
  document.querySelectorAll('[data-view-shared]').forEach((b) => {
    b.onclick = () => { state.sharedProjectId = b.dataset.viewShared; loadTeams(); };
  });
}

/** A member's read-only view of a shared project: the overview and its artifacts. */
async function renderSharedProject(body, loading) {
  const [project, artifactsRes] = await Promise.all([
    API.get(`/api/projects/${state.sharedProjectId}`),
    API.get(`/api/projects/${state.sharedProjectId}/artifacts`),
  ]);
  if (loading) loading.remove();
  const artifacts = artifactsRes.artifacts || [];
  body.innerHTML = `
    <div style="display:flex;gap:8px;align-items:center;margin-bottom:12px">
      <button class="btn btn-sm" id="back-to-team">← ${t('back')}</button>
      <strong>${esc(project.name)}</strong>
      <span class="badge" style="color:var(--text-muted)">${t('readOnlyBadge')}</span>
    </div>
    <div class="meta" style="color:var(--text-muted);font-size:.8rem;margin-bottom:12px">${esc(project.description || '')} · ${t('status')}: ${esc(project.status)}</div>
    <h4>${t('artifacts')}</h4>
    ${artifacts.length === 0 ? `<div class="empty-state">${t('noArtifacts')}</div>` : artifacts.map((a) => `
      <div class="file-row">
        <div>
          <strong>${esc(a.name)}</strong>
          <span class="badge">${t('version')} ${a.version}</span>
          <span class="badge">${esc(a.kind)}</span>
          <div class="meta" style="color:var(--text-muted);font-size:.78rem">${esc(String(a.updated_at).slice(0, 16).replace('T', ' '))}</div>
        </div>
        <div style="display:flex;gap:6px">
          <a class="btn btn-sm" href="${API.fileUrl(`/api/artifacts/${a.id}/download`)}">${t('download')}</a>
          <a class="btn btn-sm" href="${API.fileUrl(`/api/artifacts/${a.id}/export/pdf`)}">PDF</a>
        </div>
      </div>`).join('')}`;
  const backBtn = document.getElementById('back-to-team');
  if (backBtn) backBtn.onclick = () => { state.sharedProjectId = null; loadTeams(); };
}

/* ---------- admin console (Phase 7, tranche 1) ---------- */

async function loadAdmin() {
  const loading = document.getElementById('admin-loading');
  const overviewEl = document.getElementById('admin-overview');
  const usersEl = document.getElementById('admin-users');
  const errorsEl = document.getElementById('admin-errors');
  const backupsEl = document.getElementById('admin-backups');
  const metricsEl = document.getElementById('admin-metrics');
  if (!overviewEl) return;
  try {
    const [overview, usersRes, errorsRes, plansRes, backupsRes, metricsRes] = await Promise.all([
      API.get('/api/admin/overview'),
      API.get('/api/admin/users'),
      API.get('/api/admin/errors'),
      API.get('/api/plans'),
      API.get('/api/admin/backups'),
      API.get('/api/admin/metrics'),
    ]);
    const plans = plansRes.plans || [];
    const backups = backupsRes.backups || [];
    if (loading) loading.remove();
    const fmt = (n) => Number(n).toFixed(1);
    overviewEl.innerHTML = `
      <div class="stat-cards">
        <div class="stat-card"><div class="value">${overview.users.total}</div><div class="label">${t('totalUsers')} (${overview.users.admins} ${t('adminsCount')})</div></div>
        <div class="stat-card"><div class="value">${overview.projects.total}</div><div class="label">${t('totalProjects')}</div></div>
        <div class="stat-card"><div class="value">${overview.usage.calls}</div><div class="label">${t('calls')}</div></div>
        <div class="stat-card"><div class="value">${fmt(overview.usage.cost_credits)}</div><div class="label">${t('platformSpend')}</div></div>
      </div>
      <div class="stat-cards" style="margin-top:10px">
        <div class="stat-card"><div class="value">${overview.runs.agent_runs.failed + overview.runs.workflow_runs.failed}</div><div class="label">${t('failedRuns')}</div></div>
        <div class="stat-card"><div class="value">${overview.schedule_failures}</div><div class="label">${t('scheduleFailures')}</div></div>
        <div class="stat-card"><div class="value">${overview.migrations.upToDate ? t('schemaUpToDate') : `${t('schemaPending')}: ${overview.migrations.pending.length}`}</div><div class="label">${overview.migrations.driver} · v${overview.migrations.latest}</div></div>
      </div>`;
    const users = usersRes.users || [];
    usersEl.innerHTML = users.length === 0 ? '<div class="empty-state">—</div>' : `
      <table class="data">
        <thead><tr><th>ID</th><th>${t('email')}</th><th>${t('name')}</th><th>${t('credits')}</th><th>${t('planLabel')}</th><th>${t('totalProjects')}</th><th>${t('calls')}</th><th>${t('costLabel')}</th><th>${t('lastActivity')}</th><th></th></tr></thead>
        <tbody>${users.map((u) => `
          <tr><td>${u.id}</td><td style="direction:ltr;unicode-bidi:embed">${esc(u.email)}</td><td>${esc(u.name)}${u.role === 'admin' ? ` <span class="badge">${t('adminBadge')}</span>` : ''}</td>
          <td>${fmt(u.credits)}</td>
          <td><select data-plan="${u.id}"><option value="none" ${u.plan_name ? '' : 'selected'}>—</option>${plans.map((p) => `<option value="${p.id}" ${u.plan_name === p.name ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></td>
          <td>${u.projects}</td><td>${u.calls}</td><td>${Number(u.cost_credits).toFixed(3)}</td>
          <td>${u.last_activity ? esc(String(u.last_activity).slice(0, 19).replace('T', ' ')) : '—'}</td>
          <td><button class="btn btn-sm" data-adjust="${u.id}">${t('adjustCredits')}</button>
          ${u.role === 'admin'
            ? `<button class="btn btn-sm btn-danger" data-demote="${u.id}">${t('demoteToUser')}</button>`
            : `<button class="btn btn-sm" data-promote="${u.id}">${t('promoteToAdmin')}</button>`}</td></tr>`).join('')}
        </tbody>
      </table>`;
    const roleChange = async (userId, role) => {
      try {
        const res = await API.post(`/api/admin/users/${userId}/role`, { role });
        toast(`${t('toastRoleChanged')}: ${res.role}`);
        loadAdmin();
      } catch (err) { toast(err.message || t('toastError')); }
    };
    document.querySelectorAll('[data-promote]').forEach((b) => {
      b.onclick = () => {
        const u = users.find((x) => x.id === Number(b.dataset.promote));
        if (u && confirm(`${t('promoteToAdmin')} ${u.email}?`)) roleChange(u.id, 'admin');
      };
    });
    document.querySelectorAll('[data-demote]').forEach((b) => {
      b.onclick = () => {
        const u = users.find((x) => x.id === Number(b.dataset.demote));
        if (u && confirm(`${t('demoteToUser')} ${u.email}?`)) roleChange(u.id, 'user');
      };
    });
    // Tranche 5: the audited credit adjustment (amount may be negative; the
    // server refuses a negative balance with 409) and plan assignment.
    const doAdjust = async (userId) => {
      const u = users.find((x) => x.id === userId);
      const amount = prompt(`${t('adjustAmount')}${u ? ' — ' + u.email : ''}`);
      if (amount === null || amount.trim() === '') return;
      const delta = Number(amount);
      if (!Number.isFinite(delta) || delta === 0) { toast(t('invalidAmount')); return; }
      const reason = prompt(t('reasonLabel'));
      if (!reason || !reason.trim()) return;
      try {
        const res = await API.post(`/api/admin/users/${userId}/credits`, { delta, reason: reason.trim() });
        toast(`${t('toastCreditsAdjusted')}: ${Number(res.credits).toFixed(1)}`);
        loadAdmin();
      } catch (err) { toast(err.message || t('toastError')); }
    };
    document.querySelectorAll('[data-adjust]').forEach((b) => {
      b.onclick = () => doAdjust(Number(b.dataset.adjust));
    });
    const planChange = async (userId, value) => {
      try {
        if (value === 'none') await API.del(`/api/admin/users/${userId}/plan`);
        else await API.post(`/api/admin/users/${userId}/plan`, { planId: Number(value) });
        toast(t('toastPlanChanged'));
        loadAdmin();
      } catch (err) { toast(err.message || t('toastError')); loadAdmin(); }
    };
    document.querySelectorAll('[data-plan]').forEach((s) => {
      s.onchange = () => {
        const userId = Number(s.dataset.plan);
        const u = users.find((x) => x.id === userId);
        if (s.value === 'none') {
          if (u && u.plan_name && confirm(`${t('cancelPlan')} ${u.email}?`)) planChange(userId, 'none');
          else loadAdmin();
        } else {
          const p = plans.find((x) => x.id === Number(s.value));
          if (p && confirm(`${t('assignPlan')}: ${p.name} → ${u ? u.email : ''}?`)) planChange(userId, s.value);
          else loadAdmin();
        }
      };
    });
    // Tranche 6: audited backup create / download / restore / delete. Restore
    // is an exact snapshot — the confirm dialog says so before anything runs.
    if (backupsEl) {
      backupsEl.innerHTML = backups.length === 0 ? `<div class="empty-state">${t('noBackups')}</div>` : `
        <table class="data">
          <thead><tr><th>ID</th><th>${t('eventKind')}</th><th>${t('status')}</th><th>${t('tablesLabel')}</th><th>${t('rowsLabel')}</th><th>${t('sizeLabel')}</th><th>${t('dateLabel')}</th><th></th></tr></thead>
          <tbody>${backups.map((b) => `
            <tr><td>${b.id}</td>
            <td><span class="badge">${esc(b.kind === 'scheduled' ? t('backupKindScheduled') : t('backupKindManual'))}</span></td>
            <td>${b.status === 'completed' ? t('backupStatusCompleted') : `<span style="color:var(--danger,var(--text-muted))">${t('backupStatusFailed')}</span>`}</td>
            <td>${b.status === 'completed' ? b.tables : '—'}</td>
            <td>${b.status === 'completed' ? b.rows : '—'}</td>
            <td>${b.status === 'completed' ? (b.bytes / 1024).toFixed(1) + ' KB' : esc((b.error || '').slice(0, 80))}</td>
            <td>${esc(String(b.createdAt).slice(0, 19).replace('T', ' '))}</td>
            <td>${b.status === 'completed' ? `
              <a class="btn btn-sm" href="${API.fileUrl(`/api/admin/backups/${b.id}/download`)}" download>${t('download')}</a>
              <button class="btn btn-sm" data-backup-restore="${b.id}">${t('restoreBackup')}</button>` : ''}
              <button class="btn btn-sm btn-danger" data-backup-delete="${b.id}">${t('deleteBackup')}</button></td></tr>`).join('')}
          </tbody>
        </table>`;
      const createBtn = document.getElementById('admin-backup-create');
      if (createBtn) {
        createBtn.onclick = async () => {
          createBtn.disabled = true;
          try {
            await API.post('/api/admin/backups', {});
            toast(t('toastBackupCreated'));
            loadAdmin();
          } catch (err) { toast(err.message || t('toastBackupFailed')); createBtn.disabled = false; }
        };
      }
      document.querySelectorAll('[data-backup-restore]').forEach((b) => {
        b.onclick = async () => {
          if (!confirm(t('confirmRestore'))) return;
          try {
            const res = await API.post(`/api/admin/backups/${Number(b.dataset.backupRestore)}/restore`, {});
            toast(`${t('toastBackupRestored')}: ${res.rows}`);
            loadAdmin();
          } catch (err) { toast(err.message || t('toastError')); }
        };
      });
      document.querySelectorAll('[data-backup-delete]').forEach((b) => {
        b.onclick = async () => {
          if (!confirm(t('confirmDeleteBackup'))) return;
          try {
            await API.del(`/api/admin/backups/${Number(b.dataset.backupDelete)}`);
            toast(t('toastBackupDeleted'));
            loadAdmin();
          } catch (err) { toast(err.message || t('toastError')); }
        };
      });
    }
    // Tranche 7: the in-memory observability metrics — counters, uptime,
    // memory, the recent request ring and the unhandled-error ring. Read
    // only; a restart is the only reset.
    if (metricsEl) {
      const m = metricsRes;
      const up = Math.max(0, Math.floor(Number(m.uptimeSeconds) || 0));
      const uptime = `${Math.floor(up / 3600)}h ${String(Math.floor((up % 3600) / 60)).padStart(2, '0')}m`;
      metricsEl.innerHTML = `
      <div class="stat-cards">
        <div class="stat-card"><div class="value">${uptime}</div><div class="label">${t('uptimeLabel')}</div></div>
        <div class="stat-card"><div class="value">${m.requests.total}</div><div class="label">${t('totalRequests')}</div></div>
        <div class="stat-card"><div class="value">${m.requests.inFlight}</div><div class="label">${t('inFlightLabel')}</div></div>
        <div class="stat-card"><div class="value">${m.requests.status4xx}</div><div class="label">4xx</div></div>
        <div class="stat-card"><div class="value">${m.requests.status5xx}</div><div class="label">5xx</div></div>
        <div class="stat-card"><div class="value">${Number(m.memory.rssMB).toFixed(1)} MB</div><div class="label">${t('memoryUsage')}</div></div>
      </div>
      <h4 style="margin-top:14px">${t('serverErrorsLabel')}</h4>
      ${(m.serverErrors || []).length === 0 ? `<div class="empty-state">${t('noServerErrors')}</div>` : `
      <table class="data">
        <thead><tr><th>${t('dateLabel')}</th><th>${t('methodLabel')}</th><th>${t('pathLabel')}</th><th>${t('reasonLabel')}</th></tr></thead>
        <tbody>${m.serverErrors.map((e) => `
          <tr><td>${esc(String(e.ts).slice(0, 19).replace('T', ' '))}</td><td>${esc(e.method)}</td><td style="direction:ltr;unicode-bidi:embed">${esc(e.path)}</td><td style="color:var(--danger,var(--text-muted))">${esc(e.message)}</td></tr>`).join('')}
        </tbody>
      </table>`}
      <h4 style="margin-top:14px">${t('recentRequests')}</h4>
      ${(m.recentRequests || []).length === 0 ? `<div class="empty-state">${t('noRecentRequests')}</div>` : `
      <table class="data">
        <thead><tr><th>${t('methodLabel')}</th><th>${t('pathLabel')}</th><th>${t('statusLabel')}</th><th>${t('durationLabel')}</th><th>${t('dateLabel')}</th></tr></thead>
        <tbody>${m.recentRequests.slice(0, 20).map((r) => `
          <tr><td>${esc(r.method)}</td><td style="direction:ltr;unicode-bidi:embed">${esc(r.path)}</td>
          <td>${r.status >= 500 ? `<span style="color:var(--danger,var(--text-muted))">${r.status}</span>` : r.status}</td>
          <td>${r.durationMs}</td><td>${esc(String(r.ts).slice(0, 19).replace('T', ' '))}</td></tr>`).join('')}
        </tbody>
      </table>`}`;
    }
    const errors = errorsRes.errors || [];
    errorsEl.innerHTML = errors.length === 0 ? `<div class="empty-state">${t('noErrors')}</div>` : `
      <table class="data">
        <thead><tr><th>Kind</th><th>ID</th><th>User</th><th>Name</th><th>Reason</th><th>At</th></tr></thead>
        <tbody>${errors.map((e) => `
          <tr><td><span class="badge">${esc(e.kind)}</span></td><td>${e.id}</td><td>${e.user_id}</td>
          <td>${esc(e.name)}</td><td style="color:var(--danger,var(--text-muted))">${esc(e.reason)}</td>
          <td>${esc(String(e.created_at).slice(0, 19).replace('T', ' '))}</td></tr>`).join('')}
        </tbody>
      </table>`;
  } catch (err) {
    if (loading) loading.textContent = err.message;
    else if (overviewEl) overviewEl.innerHTML = `<div class="empty-state">${esc(err.message)}</div>`;
  }
}

/* ---------- render & events ---------- */

function render() {
  applyLangTheme();
  const app = document.getElementById('app');
  if (!API.token) {
    app.innerHTML = state.authMode === 'register' || state.authMode === 'login' || state.authMode === 'mfa'
      ? authHtml(state.authMode || 'login')
      : landingHtml();
    wireCommon();
    wireLanding();
    return;
  }
  appHtml().then((html) => {
    app.innerHTML = html;
    wireCommon();
    wireApp();
    if (state.tab === 'usage' || state.nav === 'usage') loadUsage();
    if (state.nav === 'credits') loadCredits();
    if (state.nav === 'account') loadAccount();
    if (state.nav === 'integrations') loadIntegrations();
    if (state.nav === 'teams') loadTeams();
    if (state.nav === 'admin') loadAdmin();
  }).catch((err) => {
    if (err.message && (err.message.includes('401') || err.message.toLowerCase().includes('authentication'))) {
      API.token = null;
      localStorage.removeItem('nova_token');
      state.user = null;
      render();
    } else {
      toast(err.message || t('toastError'));
    }
  });
}

function wireCommon() {
  const langBtn = document.getElementById('lang-btn');
  if (langBtn) langBtn.onclick = () => setLang(state.lang === 'ar' ? 'en' : 'ar');
  const themeBtn = document.getElementById('theme-btn');
  if (themeBtn) themeBtn.onclick = () => setTheme(state.theme === 'dark' ? 'light' : 'dark');
  const logoutBtn = document.getElementById('logout-btn');
  if (logoutBtn) logoutBtn.onclick = async () => {
    try { await API.post('/api/auth/logout'); } catch (_) { /* ignore */ }
    API.token = null;
    localStorage.removeItem('nova_token');
    state.user = null;
    state.project = null;
    render();
  };
}

function wireLanding() {
  const start = document.getElementById('start-btn');
  if (start) start.onclick = () => { state.authMode = 'login'; render(); };
  const authForm = document.getElementById('auth-form');
  if (authForm) {
    authForm.onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(authForm);
      const mode = state.authMode || 'login';
      const errorEl = document.getElementById('auth-error');
      errorEl.classList.add('hidden');
      try {
        // Two-step login (Phase 7, tranche 3): step one returned a challenge,
        // not a session; exchange it with the authenticator code.
        if (mode === 'mfa') {
          const data = await API.post('/api/auth/mfa/verify', { mfaToken: state.mfaToken, code: String(fd.get('code') || '').trim() });
          API.token = data.token;
          localStorage.setItem('nova_token', data.token);
          state.user = data.user;
          state.mfaToken = null;
          await loadProjects();
          state.authMode = null;
          render();
          return;
        }
        const path = mode === 'login' ? '/api/auth/login' : '/api/auth/register';
        const body = { email: fd.get('email'), password: fd.get('password') };
        if (mode === 'register') body.name = fd.get('name');
        const data = await API.post(path, body);
        if (data.mfaRequired) {
          // The account has a second factor: ask for the authenticator code.
          state.mfaToken = data.mfaToken;
          state.authMode = 'mfa';
          render();
          return;
        }
        API.token = data.token;
        localStorage.setItem('nova_token', data.token);
        state.user = data.user;
        await loadProjects();
        state.authMode = null;
        render();
      } catch (err) {
        errorEl.textContent = err.message;
        errorEl.classList.remove('hidden');
      }
    };
  }
  const mfaBack = document.getElementById('mfa-back');
  if (mfaBack) mfaBack.onclick = () => { state.mfaToken = null; state.authMode = 'login'; render(); };
  document.querySelectorAll('.auth-tabs button').forEach((b) => {
    b.onclick = () => { state.authMode = b.dataset.mode; render(); };
  });
}

function wireApp() {
  document.querySelectorAll('[data-nav]').forEach((b) => {
    b.onclick = () => {
      state.nav = b.dataset.nav; state.project = null;
      if (b.dataset.nav !== 'teams') { state.teamId = null; state.sharedProjectId = null; }
      render();
    };
  });
  document.querySelectorAll('[data-project]').forEach((b) => {
    b.onclick = () => openProject(b.dataset.project);
  });
  document.querySelectorAll('[data-tab]').forEach((b) => {
    b.onclick = () => { state.tab = b.dataset.tab; if (b.dataset.tab !== 'artifacts') state.searchResults = null; render(); };
  });
  document.querySelectorAll('[data-conv]').forEach((b) => {
    b.onclick = () => openConversation(b.dataset.conv);
  });
  const newProjectBtns = [document.getElementById('new-project-btn'), document.getElementById('new-project-btn2')];
  newProjectBtns.forEach((btn) => {
    if (!btn) return;
    btn.onclick = async () => {
      const name = prompt(t('projectName'));
      if (!name) return;
      const description = prompt(t('projectDesc')) || '';
      await API.post('/api/projects', { name, description });
      await loadProjects();
      render();
    };
  });
  const sendBtn = document.getElementById('send-btn');
  if (sendBtn) {
    sendBtn.onclick = sendMessage;
    const input = document.getElementById('chat-input');
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); }
    });
  }
  const uploadBtn = document.getElementById('upload-btn');
  if (uploadBtn) uploadBtn.onclick = uploadFile;
  const generateBtn = document.getElementById('generate-image-btn');
  if (generateBtn) generateBtn.onclick = generateImage;
  document.querySelectorAll('[data-edit-image]').forEach((b) => {
    b.onclick = () => { state.editingImageId = Number(b.dataset.editImage); render(); };
  });
  const applyEditBtn = document.getElementById('apply-edit-btn');
  if (applyEditBtn) applyEditBtn.onclick = () => applyEditImage(Number(applyEditBtn.dataset.applyEdit));
  const cancelEditBtn = document.getElementById('cancel-edit-btn');
  if (cancelEditBtn) cancelEditBtn.onclick = () => { state.editingImageId = null; render(); };
  const generateDeckBtn = document.getElementById('generate-deck-btn');
  if (generateDeckBtn) generateDeckBtn.onclick = generateDeck;
  const runCodeBtn = document.getElementById('run-code-btn');
  if (runCodeBtn) runCodeBtn.onclick = runCode;
  const codeInputEl = document.getElementById('code-input');
  if (codeInputEl) codeInputEl.oninput = () => { state.codeInput = codeInputEl.value; };
  const analyzeBtn = document.getElementById('analyze-btn');
  if (analyzeBtn) analyzeBtn.onclick = runAnalysis;
  const analysisFocusEl = document.getElementById('analysis-focus');
  if (analysisFocusEl) analysisFocusEl.oninput = () => { state.analysisFocus = analysisFocusEl.value; };
  document.querySelectorAll('[data-view-analysis]').forEach((b) => { b.onclick = () => viewAnalysis(Number(b.dataset.viewAnalysis)); });
  const generateTestsBtn = document.getElementById('generate-tests-btn');
  if (generateTestsBtn) generateTestsBtn.onclick = generateTests;
  document.querySelectorAll('[data-view-suite]').forEach((b) => { b.onclick = () => viewTestSuite(Number(b.dataset.viewSuite)); });
  const runReviewBtn = document.getElementById('run-review-btn');
  if (runReviewBtn) runReviewBtn.onclick = runReview;
  document.querySelectorAll('[data-view-review]').forEach((b) => { b.onclick = () => viewReview(Number(b.dataset.viewReview)); });
  const gitCommitBtn = document.getElementById('git-commit-btn');
  if (gitCommitBtn) gitCommitBtn.onclick = createCommit;
  const gitMessageEl = document.getElementById('git-message');
  if (gitMessageEl) gitMessageEl.oninput = () => { state.gitMessage = gitMessageEl.value; };
  document.querySelectorAll('[data-view-commit]').forEach((b) => { b.onclick = () => viewCommit(Number(b.dataset.viewCommit)); });
  document.querySelectorAll('[data-restore-commit]').forEach((b) => { b.onclick = () => restoreCommit(Number(b.dataset.restoreCommit)); });
  const createAgentBtn = document.getElementById('create-agent-btn');
  if (createAgentBtn) createAgentBtn.onclick = createAgentAction;
  document.querySelectorAll('[data-run-agent]').forEach((b) => { b.onclick = () => runAgent(Number(b.dataset.runAgent)); });
  document.querySelectorAll('[data-agent-runs]').forEach((b) => { b.onclick = () => viewAgentRuns(Number(b.dataset.agentRuns)); });
  document.querySelectorAll('[data-approve-run]').forEach((b) => { b.onclick = () => approveAgentRunAction(Number(b.dataset.approveRun)); });
  document.querySelectorAll('[data-reject-run]').forEach((b) => { b.onclick = () => rejectAgentRunAction(Number(b.dataset.rejectRun)); });
  const addWorkflowStepBtn = document.getElementById('add-workflow-step-btn');
  if (addWorkflowStepBtn) addWorkflowStepBtn.onclick = addWorkflowStep;
  document.querySelectorAll('[data-wf-remove]').forEach((b) => { b.onclick = () => removeWorkflowStep(Number(b.dataset.wfRemove)); });
  document.querySelectorAll('[data-wf-tool]').forEach((sel) => { sel.onchange = () => setWorkflowStepTool(Number(sel.dataset.wfTool), sel.value); });
  document.querySelectorAll('[data-wf-step]').forEach((el) => {
    el.oninput = () => {
      const step = state.workflowDraft.steps[Number(el.dataset.wfStep)];
      if (step) step.input[el.dataset.wfField] = el.value;
    };
  });
  const wfNameEl = document.getElementById('workflow-name');
  if (wfNameEl) wfNameEl.oninput = () => { state.workflowDraft.name = wfNameEl.value; };
  const wfDescEl = document.getElementById('workflow-description');
  if (wfDescEl) wfDescEl.oninput = () => { state.workflowDraft.description = wfDescEl.value; };
  const wfCreditsEl = document.getElementById('workflow-max-credits');
  if (wfCreditsEl) wfCreditsEl.oninput = () => { state.workflowDraft.maxCredits = Number(wfCreditsEl.value); };
  const wfApprovalEl = document.getElementById('workflow-approval');
  if (wfApprovalEl) wfApprovalEl.onchange = () => { state.workflowDraft.requireApproval = wfApprovalEl.checked; };
  const createWorkflowBtn = document.getElementById('create-workflow-btn');
  if (createWorkflowBtn) createWorkflowBtn.onclick = createWorkflowAction;
  document.querySelectorAll('[data-run-workflow]').forEach((b) => { b.onclick = () => runWorkflow(Number(b.dataset.runWorkflow)); });
  document.querySelectorAll('[data-workflow-runs]').forEach((b) => { b.onclick = () => viewWorkflowRuns(Number(b.dataset.workflowRuns)); });
  document.querySelectorAll('[data-wf-approve-run]').forEach((b) => { b.onclick = () => approveWorkflowRunAction(Number(b.dataset.wfApproveRun)); });
  document.querySelectorAll('[data-wf-reject-run]').forEach((b) => { b.onclick = () => rejectWorkflowRunAction(Number(b.dataset.wfRejectRun)); });
  const triggerWorkflowSel = document.getElementById('trigger-workflow');
  if (triggerWorkflowSel) triggerWorkflowSel.onchange = () => { state.triggerDraft.workflowId = triggerWorkflowSel.value; };
  const triggerEventSel = document.getElementById('trigger-event');
  if (triggerEventSel) triggerEventSel.onchange = () => { state.triggerDraft.event = triggerEventSel.value; };
  const createTriggerBtn = document.getElementById('create-trigger-btn');
  if (createTriggerBtn) createTriggerBtn.onclick = createTriggerAction;
  document.querySelectorAll('[data-delete-trigger]').forEach((b) => { b.onclick = () => deleteTriggerAction(Number(b.dataset.deleteTrigger)); });
  const scheduleWorkflowSel = document.getElementById('schedule-workflow');
  if (scheduleWorkflowSel) scheduleWorkflowSel.onchange = () => { state.scheduleDraft.workflowId = scheduleWorkflowSel.value; };
  const scheduleIntervalSel = document.getElementById('schedule-interval');
  if (scheduleIntervalSel) scheduleIntervalSel.onchange = () => { state.scheduleDraft.intervalMinutes = Number(scheduleIntervalSel.value); };
  const createScheduleBtn = document.getElementById('create-schedule-btn');
  if (createScheduleBtn) createScheduleBtn.onclick = createScheduleAction;
  document.querySelectorAll('[data-delete-schedule]').forEach((b) => { b.onclick = () => deleteScheduleAction(Number(b.dataset.deleteSchedule)); });
  document.querySelectorAll('[data-disable-schedule]').forEach((b) => { b.onclick = () => toggleScheduleAction(Number(b.dataset.disableSchedule), false); });
  document.querySelectorAll('[data-enable-schedule]').forEach((b) => { b.onclick = () => toggleScheduleAction(Number(b.dataset.enableSchedule), true); });
  const deckTemplateSel = document.getElementById('deck-template');
  if (deckTemplateSel) {
    deckTemplateSel.onchange = () => {
      const descEl = document.getElementById('deck-template-desc');
      const tpl = state.deckTemplates.find((x) => x.id === deckTemplateSel.value);
      if (descEl && tpl) descEl.textContent = state.lang === 'en' ? tpl.descEn : tpl.descAr;
    };
  }
  const addColorBtn = document.getElementById('add-color-btn');
  if (addColorBtn) addColorBtn.onclick = addBrandColorRow;
  const addAssetBtn = document.getElementById('add-asset-btn');
  if (addAssetBtn) addAssetBtn.onclick = addBrandAssetRow;
  const saveBrandingBtn = document.getElementById('save-branding-btn');
  if (saveBrandingBtn) saveBrandingBtn.onclick = saveBranding;
  const addMemoryBtn = document.getElementById('add-memory-btn');
  if (addMemoryBtn) addMemoryBtn.onclick = addMemory;
  const searchBtn = document.getElementById('search-btn');
  if (searchBtn) {
    searchBtn.onclick = runSearch;
    const sInput = document.getElementById('search-input');
    sInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); runSearch(); } });
  }
  document.querySelectorAll('[data-save-artifact]').forEach((b) => {
    b.onclick = () => saveArtifact(b.dataset.saveArtifact);
  });
  document.querySelectorAll('[data-new-version]').forEach((b) => {
    b.onclick = () => newArtifactVersion(b.dataset.newVersion);
  });
  document.querySelectorAll('[data-del-file]').forEach((b) => {
    b.onclick = async () => {
      if (!confirm(t('confirmDelete'))) return;
      await API.del(`/api/files/${b.dataset.delFile}`);
      render();
    };
  });
  document.querySelectorAll('[data-del-memory]').forEach((b) => {
    b.onclick = async () => {
      if (!confirm(t('confirmDelete'))) return;
      await API.del(`/api/projects/${state.project.id}/memory/${b.dataset.delMemory}`);
      render();
    };
  });
  document.querySelectorAll('[data-del-artifact]').forEach((b) => {
    b.onclick = async () => {
      if (!confirm(t('confirmDelete'))) return;
      await API.del(`/api/artifacts/${b.dataset.delArtifact}`);
      render();
    };
  });
  const backBtn = document.getElementById('back-chat-btn');
  if (backBtn) backBtn.onclick = () => { state.tab = 'chat'; state.conversationId = null; state.messages = []; render(); };
}

/* ---------- boot ---------- */

(async function boot() {
  applyLangTheme();
  if (API.token) {
    try {
      state.user = await API.get('/api/me');
      await loadProjects();
      await loadModels();
    } catch (_) {
      API.token = null;
      localStorage.removeItem('nova_token');
    }
  }
  render();
})();
