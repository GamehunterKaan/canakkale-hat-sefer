// 17HatSefer — headless core.
//
// Zero DOM, zero Leaflet, zero localStorage, zero navigator. Runs unmodified in a
// browser AND in Node, so the app's logic can be used with no webpage at all:
//
//   import { planTrips, findSchedEntry } from 'https://<user>.github.io/bus-manager/core.js';
//
// Rendering lives in ./ui.js. Nothing in this file may reference the page — that
// invariant is enforced by test/core-test.mjs, which imports this under bare node
// (where document/window/localStorage/L simply do not exist).

// Today's service day (Europe/Istanbul). A bus after midnight runs on the
// evening's timetable, so before 04:00 (the cutoff _tmMin uses) today is
// still yesterday.
export function todayParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Istanbul', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23'
  }).formatToParts(now);
  const get = k => +parts.find(p => p.type === k).value;
  const day = new Date(Date.UTC(get('year'), get('month') - 1, get('day') - (get('hour') < 4 ? 1 : 0), 12));
  const y = day.getUTCFullYear(), m = day.getUTCMonth() + 1, d = day.getUTCDate();
  const dow = day.getUTCDay();
  return {
    ymd:  `${y}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`,
    mmdd: `${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`,
    year: y,
    dayOfWeek: dow,
    isWeekend: dow === 0 || dow === 6,
  };
}

// The city's clock: raw minutes since midnight in Istanbul, whatever the
// device's timezone.
const _cityClock = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Istanbul', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export function cityNowMins(now = new Date()) { return _clockMin(_cityClock.format(now)); }

// Freshness comes from successful source verification, not the timetable's age:
// an unchanged seasonal timetable can legitimately remain current for months.
export function scheduleHealth(status, data, now = Date.now()) {
  if (status?.version !== 1 || !['ok', 'error'].includes(status.state) ||
      !Number.isFinite(status.checkedAt) || status.checkedAt > now + 300000) return 'unknown';
  if (status.state === 'error') return 'failed';
  if (now - status.checkedAt > 48 * 60 * 60 * 1000) return 'overdue';
  if (!Number.isFinite(status.dataFetchedAt)) return 'unknown';
  if (!data || status.dataFetchedAt > (data.fetchedAt || 0)) return 'outdated';
  return null;
}

// Pick today's active schedule id from scheduleData.schedules.
// Same priority as the CI picker: dated special → effective-from → weekday/weekend.
export function pickActiveScheduleId(schedules, today) {
  if (!schedules?.length) return null;
  // 1. Specials whose dates contain today's MM-DD (year-aware).
  const specials = schedules
    .filter(s => s.kind === 'special')
    .filter(s => s.year == null || s.year === today.year)
    .filter(s => Array.isArray(s.dates) && s.dates.includes(today.mmdd))
    .sort((a, b) => {
      const pri = id => /arefe/.test(id) ? 0 : /bayram/.test(id) ? 1 : 2;
      const pa = pri(a.id), pb = pri(b.id);
      if (pa !== pb) return pa - pb;
      return (a.dates.length - b.dates.length); // single > range
    });
  if (specials.length) return specials[0].id;
  // 2. Effective-from override matching today's day-of-week.
  const wantKind = today.isWeekend ? 'effective-weekend' : 'effective-weekday';
  const eff = schedules
    .filter(s => s.kind === wantKind && effectiveInForce(s, today))
    .sort((a, b) => effectiveDate(b, today).localeCompare(effectiveDate(a, today)));
  if (eff.length) return eff[0].id;
  // 3. Regular weekday / weekend. Never the other week part's: with only an
  //    upcoming timetable for today's, no timetable applies today.
  const reg = schedules.find(s => s.kind === (today.isWeekend ? 'weekend' : 'weekday'));
  return reg?.id ?? null;
}

// An effective-from timetable is in force from its date on, across New Year.
// Discovery gives the date its year; older data without one counts within
// today's year.
const effectiveDate = (s, today) => `${s.year ?? today.year}-${s.effectiveFrom}`;
export const effectiveInForce = (s, today) =>
  !!s.effectiveFrom && effectiveDate(s, today) <= (today.ymd ?? `${today.year}-${today.mmdd}`);

// A route-specific weekday PDF replaces those routes on the named days.
// Other routes keep the selected regular/effective timetable. A dated holiday
// timetable takes precedence over the normal weekly service.
export function scheduleForDay(schedules, today) {
  const base = schedules?.find(s => s.id === pickActiveScheduleId(schedules, today));
  if (!base || base.kind === 'special' || base.unavailable) return base || null;
  const day = today.dayOfWeek ?? new Date(`${today.year}-${today.mmdd}T12:00:00Z`).getUTCDay();
  const overrides = schedules.filter(s => s.kind === 'recurring' && s.weekdays?.includes(day) &&
    (s.effectiveFrom ? effectiveInForce(s, today)
      : (s.year == null || s.year === today.year) && (!s.dates?.length || s.dates.includes(today.mmdd))));
  if (!overrides.length) return base;
  // Without a last verified copy we cannot safely infer which routes an
  // unreadable supplement changes. Keep the affected day's data unavailable.
  if (overrides.some(s => s.unavailable)) return { ...base, routes:{}, unavailable:true, appliedOverrides:overrides };
  const routes = { ...base.routes };
  // The site's timetables carry the line's code; older PDF-parsed ones only
  // a name that starts with it.
  const identity = (name, route) => route.code ?? schedCodeNorm((route.name || name).split(/\s+/)[0]) +
    (/EKSPRES/i.test(route.name || name) ? '-E' : '');
  for (const override of overrides) for (const [name, route] of Object.entries(override.routes || {})) {
    const id = identity(name, route);
    for (const [key, saved] of Object.entries(routes)) if (identity(key, saved) === id) delete routes[key];
    routes[name] = route;
  }
  return { ...base, routes, appliedOverrides:overrides };
}

// ══════════════════════════════════════════════════════════════
// PLANNER
// ══════════════════════════════════════════════════════════════
// ── Shared geography + text folding ─────────────────────────────────────────
// The Çanakkale bounding box, in ONE place. Three consumers must agree on it or
// the app breaks quietly: the browser map clamps panning to it, applyPoint
// rejects picks outside it, and the monthly POI build clips its Overture extract
// to it. Widen it in a private copy and the rebuild keeps silently discarding
// places inside the new area.
export const MAP_BOUNDS = [[39.95, 26.30], [40.25, 26.55]];   // [SW lat,lng], [NE lat,lng]

// Strip Turkish diacritics and lowercase, for accent-insensitive matching.
// Shared for the same reason: the POI build folds place names to key its dedupe,
// and the app folds the user's query to match against them. Two copies that
// drift apart desynchronise the dedupe from the search, and duplicate rows
// quietly reappear.
export function foldTr(s) {
  return (s || '').toLocaleLowerCase('tr')
    .replace(/ı/g, 'i').replace(/ç/g, 'c').replace(/ğ/g, 'g')
    .replace(/ö/g, 'o').replace(/ş/g, 's').replace(/ü/g, 'u');
}

// User-configurable preferences. Loaded once at startup; defaults below.
export const SETTINGS_DEFAULTS = { walkRadius: 900, walkSpeedMpm: 72, theme: 'dark' };

export const STR = {
  tr: {
    // ── App / onboarding ──
    appName: '17HatSefer',
    obSub: 'Çanakkale otobüslerini canlı takip edin, rotanızı planlayın ve otobüsün durağınıza ne zaman geleceğini öğrenin.',
    obSched: 'Sefer saatleri',
    obPlan: 'Rota planla',
    // ── Planner controls ──
    btnOrigin: 'Nereden', btnDest: 'Nereye', btnPlan: 'Planla', odPick: 'Haritada bir nokta seçin', clearBtn: 'Temizle', bmAdd: 'Ekle', phCount: '{n} seçenek',
    swapDir: 'Yön değiştir', swapDirTitle: 'Başlangıç ve hedefi değiştir',
    tNow: 'Şimdi', tPlus30: '+30 dk', tPlus1h: '+1 sa', tCustom: 'Saat seç',
    tDepart: 'Kalkış', tArrive: 'Varış',
    arriveByLabel: 'En geç {time} varış için planlanıyor.',
    leaveAtArriveAt: '{leave} çıkış → {arrive} varış',
    noTripInTime: 'Bu saate yetiştiren sefer bulunamadı.',
    arriveTimePast: 'Bu saat bugün için geçti — varış planı aynı gün içinde çalışır. Yarın için Kalkış modunu kullanın.',
    shareTripBtn: 'Paylaş', shareTripTitle: 'Yolculuğu paylaş',
    tripShareText: '{route} · {from} → {to} — 17HatSefer',
    tripLinkGone: 'Paylaşılan yolculuk artık oluşturulamıyor (sefer verisi değişmiş olabilir). Rota yeniden planlanıyor…',
    tripLinkRestored: 'Paylaşılan yolculuk yüklendi.',
    waitingMap: 'Harita bekleniyor…',
    // ── Planner results / hints ──
    calcRoutes: 'Rotalar hesaplanıyor…',
    noConnectionLong: 'Bu konum ve hedef için hat bulunamadı.',
    resultsDirect: 'Bağlantılı Hatlar',
    resultsTransfer: 'Aktarmalı Hatlar',
    foundN: '{n} hat bulundu. Detay için bir hatta tıklayın.',
    foundNMulti: '{n} seçenek bulundu (aktarmalı dahil).',
    walksTooLong: 'Yürüme mesafeleri ayarınızdan uzun.',
    longWalk: 'Uzun yürüyüş', longWalkTitle: 'Yürüme yarıçapından uzun',
    lastBus: 'Son sefer', lastBusTitle: 'Bugünün son seferi',
    lastSeferNote: 'Bugünün son seferi',
    oneTransfer: '1 aktarma',
    min: 'dk',
    metaMulti: '{a} + {b} durak · {ride} dk yolculuk',
    metaDirect: '{n} durak arası',
    transferWalkParen: '({dist} aktarma yürüyüşü)',
    sameStopParen: '(aynı durakta)',
    noActiveBus: 'Aktif araç yok', activeShort: 'aktif', live: 'Canlı', liveTitle: 'Canlı otobüs konumuna göre',
    taxiTitle: 'Taksi', taxiSub: '{km} km · ~{min} dk',
    tipYou: 'Konumunuz', tipDest: 'Hedefiniz', nearest: '(en yakın)',
    outOfBounds: 'Bu konum Çanakkale sınırlarının dışında. Lütfen haritadan bir nokta seçin.',
    // ── Trip detail ──
    backToLines: 'Seçenekler',
    mlTitle: 'Aktarmalı Yolculuk · Tahmini {eta} dk',
    walkStep: '{mins} dk yürüyüş',
    walkToStop: '{dist} · {stop} durağına',
    walkToDest: '{dist} · Hedefe',
    legRide: '{sc} durak · {ride} dk',
    nextDepIn: 'Sıradaki kalkış ~{mins} dk içinde',
    xferWalkText: '{mins} dk · {dist} aktarma yürüyüşü',
    sameStopXfer: 'Aynı durakta aktarma',
    xferTitle: 'Aktarma · {stop}',
    xferDetail: "{xfer} · {code} sıradaki kalkışı {clock} (~{wait} dk bekleme)",
    walkBoardDetail: '{dist} · {mins} dk yürüyüş · Biniş noktası',
    walkAlightDetail: '{dist} · {mins} dk yürüyüş · İniş noktası',
    journeySummary: 'Yolculuk Özeti',
    startTrip: 'Yola Çık', startTripPlanAhead: 'Adım adım yol tarifi yalnızca “şimdi” için. Saati sıfırla.',
    navWalkTo: '{stop} durağına yürü', navWalkToDest: 'Hedefe yürü', navWalkSecondary: 'Yaklaşık {mins} dk yürüyüş',
    navWaitAt: '{stop} durağında bekle', navBusHere: 'Otobüs durakta — bin!', navBusApproaching: 'Otobüs {n} durak ötede',
    navNextDep: '{time} kalkışlı sefer · ~{mins} dk', navNoSchedule: 'Sefer bilgisi yok',
    navRideTo: '{stop} durağına kadar git', navStopsLeft: '{n} durak kaldı', navGetOffNow: 'Sıradaki durakta in!', navOnBus: 'Otobüstesin',
    navTransferWalk: 'Aktarma: {stop} durağına yürü', navTransferSame: 'Aktarma: aynı durakta ({stop}) bekle', navTransferSameSub: 'Yürümene gerek yok',
    navArrivedTitle: 'Vardın!', navArrivedSub: 'Yolculuk tamamlandı',
    navIBoarded: 'Bindim', navIGotOff: 'İndim', navImHere: 'Geldim', navNext: 'Devam', navBack: 'Geri', navEnd: 'Bitir',
    stepWalk: 'yürüyüş', boardingPoint: 'Biniş noktası', alightPoint: 'İniş noktası',
    waitDepart: '{time} kalkışı', waitDepartTomorrow: 'Yarın {time} kalkışı',
    arrivesAt: 'Durağa ~{time}\'de gelir', arrivesAtTomorrow: 'Durağa ~{time}\'de gelir (yarın)',
    schedUnknown: 'Program bilinmiyor', waitBusArrived: 'Otobüs durağa geldi', waitLive: 'Canlı konum', noLive: 'Canlı konum yok',
    incomingBuses: 'Biniş Noktasına Gelen Otobüsler', busArrivedExcl: 'Durağa geldi!', stopsAwayText: '{n} durak uzakta',
    activeOnRoute: 'Güzergahta Aktif Otobüsler', stopsLeft: '{n} durak kaldı', busAwayDetail: '{plate} · {n} durak uzakta',
    popupNow: 'Son durak:', popupNext: 'Sıradaki:', popupAccessible: 'Engelli erişimli',
    routeNotFound: '{code} hattı bulunamadı.', dirN: 'Yön {n}', busesLoading: 'Otobüsler yükleniyor…',
    updatedJustNow: 'Güncellendi: {time} · 15 sn’de bir yenilenir', liveAgeNote: 'Konumlar {n} sn önce alındı · 15 sn’de bir yenilenir', popupAge: '{n} sn önceki konum', noActiveBuses: 'Şu an bu yönde aktif otobüs yok.', otherDirBuses: 'Diğer yönde {n} otobüs var.',
    liveFailed: 'Canlı konumlar alınamadı. Tekrar denenecek.', locUnknown: 'Güzergah dışında', busWord: 'Otobüs',
    routeDataLoading: 'Hat verileri yükleniyor…', routeDataFailed: 'Hat verileri yüklenemedi.',
    atStopShort: 'Durakta', liveBtn: 'Canlı', canli: 'Canlı', trackBack: 'Geri',
    statusArrived: 'Durakta ({n})', statusApproaching: '{n} durak uzakta · ~{m} dk', statusLiveOff: 'canlı',
    nowWord: 'Şimdi',
    rideStep: '{code} ile {sc} durak', ridePath: '{from} → {to}',
    totalEst: 'Toplam tahmini süre',
    navEtaTitle: 'Tahmini varış', navEtaArrive: '~{time} · {mins} dk', navEtaCalc: 'Hesaplanıyor…', navEtaNow: 'Neredeyse vardın',
    
    schedTimes: 'Programlı Seferler', schedApprox: '(yaklaşık)',
    routeStops: 'Güzergah Durakları',
    nextRun: 'Sıradaki sefer: {time}',
    mlWalk: '{mins} dk · {dist} yürüyüş',
    mlBoard: 'Biniş: {stop}',
    mlLeg1Main: '{wait} dk bekleme + {ride} dk yolculuk',
    mlLegDetail: '{sc} durak · {from} → {to}',
    sameStopShort: ' (aynı durak)',
    mlXferWalk: '{mins} dk yürüme · {dist} · ',
    mlWaitMin: '{wait} dk bekleme',
    mlRideOnly: '{ride} dk yolculuk',
    mlAlight: 'İniş: {stop} → hedef',
    tlBoard: 'Biniş', tlAlight: 'İniş',
    // ── Stops / Duraklar / bars / guide / GPS / tracker / push ──
    stopSearchPh: 'Durak adı ara…',
    savedPlaces: 'Yerlerim', savedPlacesN: 'Yerlerim ({n})',
    favsTitle: 'Favoriler', recentOpenedTitle: 'Son açılanlar', nearbyTitle: 'Yakındaki duraklar',
    nearbyDenied: 'Konum izni verilmedi. Yakındaki durakları göstermek için izin verin.',
    nearbyLoading: 'Yakındaki duraklar yükleniyor…',
    favAdd: 'Favorilere ekle', favRemove: 'Favoriden çıkar',
    guideStartHeadline: 'Başlangıç noktanızı seçin', guideDestHeadline: 'Hedef noktanızı seçin',
    guideDestSub: 'Gitmek istediğiniz yere haritada dokunun, yeri arayın ya da Yerlerim\'den seçin.',
    hintClickStart: 'Haritaya tıklayın → başlangıç seçin.', hintRouteRefresh: 'Rota yenileniyor…',
    planningFor: '{label} için planlanıyor.',
    phMap: 'Haritayı göster', phLines: 'Seçenekleri göster',
    hintNearbyStops: 'Haritaya tıklayın → yakın durakları görün.',
    geoUnsupported: 'Konum desteği yok.', gettingGPS: 'GPS alınıyor…', gpsFailed: 'Konum alınamadı.',
    pickLocFirst: 'Önce haritada bir konum seçin.', locNamePrompt: 'Konum adı:',
    stopDataFailed: 'Durak verisi yüklenemedi: {err}',
    
    
    nearbyStopsTitle: 'Yakındaki Duraklar', goToStop: 'Buraya git', fromStop: 'Buradan', openInDuraklar: 'Durak detayı', loadingShort: 'Yükleniyor…',
    noLinesFound: 'Hat bulunamadı.', noRunsToday: 'Bugün sefer kalmadı', 
    busAtStopIn: '{n} dk · {time}', busAtStopNow: 'Şimdi · {time}',
    nearbyCount: '{name} yakınında {n} durak.',
    clearBookmarksConfirm: 'Tüm kaydedilen yerler silinecek. Devam edilsin mi?', cleared: 'Temizlendi.',
    unitMpm: 'm/dk',
    offlineHintSize: 'Çanakkale bölgesindeki harita karoları cihaza indirilir. İnternet yokken bile bu alanda kaydırma/yakınlaştırma çalışır. ~{count} karo, ~{size} MB.',
    tomorrowParen: ' (yarın)',
    stopDataLoadingShort: 'Durak verisi yükleniyor…', noMatchStop: 'Eşleşen durak yok.', resultsTitle: 'Sonuçlar',
    favHint: 'Bir durağın yanındaki yıldıza basarak favorilere ekleyin.',
    shareText: '{name} — 17HatSefer', linkCopied: 'Bağlantı kopyalandı.', copyLinkPrompt: 'Bağlantıyı kopyalayın:',
    stopNotFound: 'Durak bulunamadı.', noRoutesThisStop: 'Bu duraktan geçen hat bulunamadı.',
    shareStopTitle: 'Durağı paylaş', showOnMapCta: 'Haritada göster', routesHere: 'Buradan geçen hatlar',
    guideGps: 'Konumumu kullan', guideOr: 'veya haritaya dokunun',
    clearRecentsConfirm: 'Son hedefler geçmişi silinecek. Devam edilsin mi?',
    onboardingReset: 'Tanıtım sıfırlandı. Bir sonraki açılışta tekrar görünecek.',
    cancelled: 'İptal edildi.', cancelBtn: 'İptal et',
    offlineDone: 'Tamamlandı: {ok} / {total} karo önbelleğe alındı.',
    bmEmpty: 'Henüz kayıtlı yer yok.<br>Haritada bir nokta seçip <b>+ Ekle</b>\'ye tıklayın.',
    bmStart: 'Başlangıç', bmDest: 'Hedef', bmDelete: 'Sil', tileErrors: 'hata', retryBtn: 'Tekrar dene',
    distAwayM: '{d} m uzakta', distAwayKm: '{d} km uzakta', routesCount: '{n} hat', locWord: 'Konum',
    cardOrigin: 'Konum — En yakın durak', cardDest: 'Hedef — En yakın durak', saveBtn: 'Kaydet', saveBtnTitle: 'Yerlerime kaydet', savedBtn: 'Kaydedildi',
    searchLoading: 'Durak verisi yükleniyor…',
    // ── Map place search ──
    mapSearchPh: 'Yer, adres veya durak ara…',
    msStops: 'Duraklar', msPlaces: 'Yerler', msSaved: 'Kayıtlı yerler', msRecent: 'Son aramalar',
    msSearching: 'Yerler aranıyor…', msNoResult: 'Sonuç bulunamadı.',
    msOffline: 'Çevrimdışı — şimdilik yalnızca duraklarda arama yapılabiliyor.',
    msFailed: 'Yer araması şu an kullanılamıyor.',
    msClear: 'Aramayı temizle', msClose: 'Kapat',
    msSetOrigin: 'Buradan başla', msSetDest: 'Buraya git', msOpenStop: 'Durak detayı',
    msNearest: 'En yakın durak: {name} · {dist}', msNoStopNear: 'Yakında durak yok.',
    // ── Settings ──
    setTitle: 'Ayarlar', setBack: 'Geri',
    setAppearance: 'Görünüm', themeDark: 'Karanlık', themeLight: 'Aydınlık', themeSystem: 'Sistem',
    setLangLabel: 'Dil / Language',
    setWalkRadius: 'Maksimum yürüme mesafesi:', setWalkRadiusHint: 'Yürünebilir mesafe sınırı. Daha uzaksa o durak için rota önerilmez.',
    setWalkSpeed: 'Yürüme hızı:', setWalkSpeedHint: 'ETA hesaplaması için kullanılır. Varsayılan 72 m/dk (≈4.3 km/sa).',
    setOffline: 'Çevrimdışı harita', setOfflineBtn: 'Haritayı offline indir',
    setOfflineHint: 'Çanakkale bölgesindeki harita karoları cihaza indirilir. İnternet yokken bile bu alanda kaydırma/yakınlaştırma çalışır.',
    setData: 'Veri', setClearBookmarks: 'Kaydedilen yerleri temizle', setClearRecents: 'Son hedefleri temizle', setReshowOnboarding: 'Tanıtımı tekrar göster',
    setAbout: 'Hakkında', setDevSite: 'Geliştirici sitesi', setGitHub: 'GitHub', setContact: 'İletişim',
    // ── Schedule ──
    schedLoading: 'Seferler yükleniyor…',
    dirOut: 'Gidiş', dirIn: 'Dönüş', 
    tripFrom: 'Bu sefer {stop} durağından kalkar.', tripTo: 'Bu sefer {stop} durağında biter.', tripNote: 'Tarifedeki not: {note}',
    schedNoData: 'Veri alınamadı. Sayfayı yenileyin.',
    schedDone: 'Tamamlandı.', schedUpdating: 'Veriler güncelleniyor…',
    schedError: 'Hata: {err}', schedLoadFail: 'Yüklenemedi: {err}', stopsLoaded: '{n} durak',
    schedRemaining: '{n} sefer kaldı', schedNoneLeft: 'Sefer kalmadı', schedTotal: '{n} sefer', schedLastBusOnRoad: 'Son otobüs yolda',
    schedNoneTodayLong: 'Bugün için sefer kalmadı.', schedNoneForDay: 'Bu gün tipi için sefer bulunamadı.',
    schedNoTimetableToday: 'Bugün için geçerli bir tarife yayımlanmadı. Diğer günlerin tarifelerine sekmelerden bakabilirsiniz.',
    schedOverrideToday: 'Bugün {day} sefer saatleri geçerli.', schedOverrideOther: '{day} günleri farklı saatlerle çalışır.', schedOverrideLink: '{day} çizelgesi',
    schedHealthFailed: 'Bazı sefer tarifeleri güncellenemedi. Gösterilen saatler eski olabilir.',
    schedHealthOverdue: 'Seferler son 48 saatte doğrulanamadı. Saatleri belediyenin güncel tarifesinden kontrol edin.',
    schedHealthUnknown: 'Seferlerin güncelliği doğrulanamadı. Saatleri belediyenin güncel tarifesinden kontrol edin.',
    schedHealthOutdated: 'Yeni tarife var. Gösterilen saatler henüz güncellenmedi.',
    schedCurrentSources: 'Belediyenin güncel tarifeleri',
    schedUnavailable: 'Bu tarife şu anda gösterilemiyor. Güncel saatler için belediyenin sitesine bakın.',
    navSched: 'Seferler', navPlanner: 'Rota', navStops: 'Duraklar',
    
  },
  en: {
    appName: '17HatSefer',
    obSub: 'Track Çanakkale buses live, plan your route, and find out when the bus reaches your stop.',
    obSched: 'Timetables',
    obPlan: 'Plan a trip',
    btnOrigin: 'From', btnDest: 'To', btnPlan: 'Plan', odPick: 'Choose a point on the map', clearBtn: 'Clear', bmAdd: 'Add', phCount: '{n} options',
    swapDir: 'Swap', swapDirTitle: 'Swap origin and destination',
    tNow: 'Now', tPlus30: '+30 min', tPlus1h: '+1 hr', tCustom: 'Pick time',
    tDepart: 'Depart', tArrive: 'Arrive',
    arriveByLabel: 'Planning to arrive by {time}.',
    leaveAtArriveAt: 'Leave {leave} → arrive {arrive}',
    noTripInTime: 'No trip gets you there by that time.',
    arriveTimePast: 'That time has already passed today — arrive-by plans within the same day. Use Depart mode for tomorrow.',
    shareTripBtn: 'Share', shareTripTitle: 'Share trip',
    tripShareText: '{route} · {from} → {to} — 17HatSefer',
    tripLinkGone: 'The shared trip can no longer be built (schedule data may have changed). Replanning the route…',
    tripLinkRestored: 'Shared trip loaded.',
    waitingMap: 'Waiting for map…',
    calcRoutes: 'Finding routes…',
    noConnectionLong: 'No route found for this origin and destination.',
    resultsDirect: 'Connecting Lines',
    resultsTransfer: 'Lines with Transfer',
    foundN: '{n} lines found. Tap one for details.',
    foundNMulti: '{n} options found (incl. transfers).',
    walksTooLong: 'Walking distances are longer than your setting.',
    longWalk: 'Long walk', longWalkTitle: 'Longer than your walking radius',
    lastBus: 'Last bus', lastBusTitle: "Today's last departure",
    lastSeferNote: "Today's last departure",
    oneTransfer: '1 transfer',
    min: 'min',
    metaMulti: '{a} + {b} stops · {ride} min ride',
    metaDirect: '{n} stops',
    transferWalkParen: '({dist} transfer walk)',
    sameStopParen: '(same stop)',
    noActiveBus: 'No active bus', activeShort: 'active', live: 'Live', liveTitle: 'Based on live bus position',
    taxiTitle: 'Taxi', taxiSub: '{km} km · ~{min} min',
    tipYou: 'Your location', tipDest: 'Your destination', nearest: '(nearest)',
    outOfBounds: 'This location is outside Çanakkale. Please pick a point on the map.',
    // ── Trip detail ──
    backToLines: 'Options',
    mlTitle: 'Transfer trip · est. {eta} min',
    walkStep: '{mins} min walk',
    walkToStop: '{dist} · to {stop}',
    walkToDest: '{dist} · to destination',
    legRide: '{sc} stops · {ride} min',
    nextDepIn: 'Next departure in ~{mins} min',
    xferWalkText: '{mins} min · {dist} transfer walk',
    sameStopXfer: 'Transfer at the same stop',
    xferTitle: 'Transfer · {stop}',
    xferDetail: '{xfer} · next {code} at {clock} (~{wait} min wait)',
    walkBoardDetail: '{dist} · {mins} min walk · Boarding point',
    walkAlightDetail: '{dist} · {mins} min walk · Drop-off point',
    journeySummary: 'Journey Summary',
    startTrip: 'Start Trip', startTripPlanAhead: 'Step-by-step guidance is for “now” only. Reset the time.',
    navWalkTo: 'Walk to {stop}', navWalkToDest: 'Walk to your destination', navWalkSecondary: 'About {mins} min walk',
    navWaitAt: 'Wait at {stop}', navBusHere: 'Bus is at the stop — board!', navBusApproaching: 'Bus is {n} stops away',
    navNextDep: '{time} departure · ~{mins} min', navNoSchedule: 'No schedule info',
    navRideTo: 'Ride to {stop}', navStopsLeft: '{n} stops left', navGetOffNow: 'Get off at the next stop!', navOnBus: 'On the bus',
    navTransferWalk: 'Transfer: walk to {stop}', navTransferSame: 'Transfer: wait at the same stop ({stop})', navTransferSameSub: 'No walking needed',
    navArrivedTitle: 'You have arrived', navArrivedSub: 'Trip complete',
    navIBoarded: 'I boarded', navIGotOff: 'I got off', navImHere: 'I\'m here', navNext: 'Next', navBack: 'Back', navEnd: 'End',
    stepWalk: 'walk', boardingPoint: 'Boarding point', alightPoint: 'Drop-off point',
    waitDepart: '{time} departure', waitDepartTomorrow: 'Tomorrow {time} departure',
    arrivesAt: 'Arrives at stop ~{time}', arrivesAtTomorrow: 'Arrives at stop ~{time} (tomorrow)',
    schedUnknown: 'Schedule unknown', waitBusArrived: 'Bus has arrived', waitLive: 'Live position', noLive: 'No live position',
    incomingBuses: 'Buses Approaching the Boarding Stop', busArrivedExcl: 'At the stop!', stopsAwayText: '{n} stops away',
    activeOnRoute: 'Active Buses on the Route', stopsLeft: '{n} stops left', busAwayDetail: '{plate} · {n} stops away',
    popupNow: 'Last stop:', popupNext: 'Next:', popupAccessible: 'Wheelchair accessible',
    routeNotFound: 'Line {code} not found.', dirN: 'Dir {n}', busesLoading: 'Loading buses…',
    updatedJustNow: 'Updated: {time} · refreshes every 15 s', liveAgeNote: 'Positions from {n} s ago · refreshes every 15 s', popupAge: 'Position from {n} s ago', noActiveBuses: 'No active buses in this direction right now.', otherDirBuses: '{n} in the other direction.',
    liveFailed: 'Could not load live positions. Will retry.', locUnknown: 'Off the route', busWord: 'Bus',
    routeDataLoading: 'Loading line data…', routeDataFailed: 'Could not load line data.',
    atStopShort: 'At the stop', liveBtn: 'Live', canli: 'Live', trackBack: 'Back',
    statusArrived: 'At the stop ({n})', statusApproaching: '{n} stops away · ~{m} min', statusLiveOff: 'live',
    nowWord: 'Now',
    rideStep: '{sc} stops on {code}', ridePath: '{from} → {to}',
    totalEst: 'Total estimated time',
    navEtaTitle: 'Est. arrival', navEtaArrive: '~{time} · {mins} min', navEtaCalc: 'Calculating…', navEtaNow: 'Almost there',
    
    schedTimes: 'Scheduled Departures', schedApprox: '(approx.)',
    routeStops: 'Route Stops',
    nextRun: 'Next run: {time}',
    mlWalk: '{mins} min · {dist} walk',
    mlBoard: 'Board: {stop}',
    mlLeg1Main: '{wait} min wait + {ride} min ride',
    mlLegDetail: '{sc} stops · {from} → {to}',
    sameStopShort: ' (same stop)',
    mlXferWalk: '{mins} min walk · {dist} · ',
    mlWaitMin: '{wait} min wait',
    mlRideOnly: '{ride} min ride',
    mlAlight: 'Drop-off: {stop} → destination',
    tlBoard: 'Board', tlAlight: 'Drop-off',
    // ── Stops / Duraklar / bars / guide / GPS / tracker / push ──
    stopSearchPh: 'Search stop name…',
    savedPlaces: 'My Places', savedPlacesN: 'My Places ({n})',
    favsTitle: 'Favorites', recentOpenedTitle: 'Recently opened', nearbyTitle: 'Nearby stops',
    nearbyDenied: 'Location permission denied. Allow it to show nearby stops.',
    nearbyLoading: 'Loading nearby stops…',
    favAdd: 'Add to favorites', favRemove: 'Remove from favorites',
    guideStartHeadline: 'Choose your starting point', guideDestHeadline: 'Choose your destination',
    guideDestSub: 'Tap where you want to go on the map, search for it, or pick one of My Places.',
    hintClickStart: 'Tap the map → choose start.', hintRouteRefresh: 'Refreshing route…',
    planningFor: 'Planning for {label}.',
    phMap: 'Show map', phLines: 'Show options',
    hintNearbyStops: 'Tap the map → see nearby stops.',
    geoUnsupported: 'Location not supported.', gettingGPS: 'Getting GPS…', gpsFailed: 'Could not get location.',
    pickLocFirst: 'Pick a location on the map first.', locNamePrompt: 'Location name:',
    stopDataFailed: 'Could not load stop data: {err}',
    
    
    nearbyStopsTitle: 'Nearby Stops', goToStop: 'Go here', fromStop: 'From here', openInDuraklar: 'Stop details', loadingShort: 'Loading…',
    noLinesFound: 'No lines found.', noRunsToday: 'No runs left today', 
    busAtStopIn: '{n} min · {time}', busAtStopNow: 'Now · {time}',
    nearbyCount: '{n} stops near {name}.',
    clearBookmarksConfirm: 'All saved places will be deleted. Continue?', cleared: 'Cleared.',
    unitMpm: 'm/min',
    offlineHintSize: 'Map tiles for the Çanakkale region are downloaded to your device. Panning/zooming works in this area even offline. ~{count} tiles, ~{size} MB.',
    tomorrowParen: ' (tomorrow)',
    stopDataLoadingShort: 'Loading stop data…', noMatchStop: 'No matching stops.', resultsTitle: 'Results',
    favHint: 'Tap the star next to a stop to add it to favorites.',
    shareText: '{name} — 17HatSefer', linkCopied: 'Link copied.', copyLinkPrompt: 'Copy the link:',
    stopNotFound: 'Stop not found.', noRoutesThisStop: 'No lines serve this stop.',
    shareStopTitle: 'Share stop', showOnMapCta: 'Show on map', routesHere: 'Lines serving this stop',
    guideGps: 'Use my location', guideOr: 'or tap the map',
    clearRecentsConfirm: 'Recent destinations history will be cleared. Continue?',
    onboardingReset: 'Intro reset. It will show again next time you open the app.',
    cancelled: 'Cancelled.', cancelBtn: 'Cancel',
    offlineDone: 'Done: {ok} / {total} tiles cached.',
    bmEmpty: 'No saved places yet.<br>Pick a point on the map and tap <b>+ Add</b>.',
    bmStart: 'Start', bmDest: 'Destination', bmDelete: 'Delete', tileErrors: 'errors', retryBtn: 'Try again',
    distAwayM: '{d} m away', distAwayKm: '{d} km away', routesCount: '{n} lines', locWord: 'Location',
    cardOrigin: 'From — Nearest stop', cardDest: 'To — Nearest stop', saveBtn: 'Save', saveBtnTitle: 'Save to My Places', savedBtn: 'Saved',
    searchLoading: 'Loading stop data…',
    // ── Map place search ──
    mapSearchPh: 'Search a place, address or stop…',
    msStops: 'Stops', msPlaces: 'Places', msSaved: 'Saved places', msRecent: 'Recent searches',
    msSearching: 'Searching places…', msNoResult: 'No results found.',
    msOffline: 'Offline — only stops can be searched right now.',
    msFailed: 'Place search is unavailable right now.',
    msClear: 'Clear search', msClose: 'Close',
    msSetOrigin: 'Start here', msSetDest: 'Go here', msOpenStop: 'Stop details',
    msNearest: 'Nearest stop: {name} · {dist}', msNoStopNear: 'No stop nearby.',
    setTitle: 'Settings', setBack: 'Back',
    setAppearance: 'Appearance', themeDark: 'Dark', themeLight: 'Light', themeSystem: 'System',
    setLangLabel: 'Language / Dil',
    setWalkRadius: 'Maximum walking distance:', setWalkRadiusHint: 'Walkable distance limit. Stops farther than this are not suggested.',
    setWalkSpeed: 'Walking speed:', setWalkSpeedHint: 'Used for ETA math. Default 72 m/min (≈4.3 km/h).',
    setOffline: 'Offline map', setOfflineBtn: 'Download map offline',
    setOfflineHint: 'Map tiles for the Çanakkale region are downloaded to your device. Panning/zooming works in this area even without internet.',
    setData: 'Data', setClearBookmarks: 'Clear saved places', setClearRecents: 'Clear recent destinations', setReshowOnboarding: 'Show the intro again',
    setAbout: 'About', setDevSite: 'Developer site', setGitHub: 'GitHub', setContact: 'Contact',
    schedLoading: 'Loading schedules…',
    dirOut: 'Outbound', dirIn: 'Inbound', 
    tripFrom: 'This trip starts at {stop}.', tripTo: 'This trip ends at {stop}.', tripNote: 'Timetable note: {note}',
    schedNoData: 'Could not load data. Refresh the page.',
    schedDone: 'Done.', schedUpdating: 'Updating data…',
    schedError: 'Error: {err}', schedLoadFail: 'Could not load: {err}', stopsLoaded: '{n} stops',
    schedRemaining: '{n} runs left', schedNoneLeft: 'No runs left', schedTotal: '{n} runs', schedLastBusOnRoad: 'Last bus on the way',
    schedNoneTodayLong: 'No more runs today.', schedNoneForDay: 'No runs found for this day type.',
    schedNoTimetableToday: 'No timetable is published for today. The tabs show the timetables of other days.',
    schedOverrideToday: "Today the {day} timetable applies.", schedOverrideOther: 'Runs on different times on {day}.', schedOverrideLink: '{day} timetable',
    schedHealthFailed: 'Some timetables could not be updated. Displayed times may be outdated.',
    schedHealthOverdue: 'Timetables have not been verified in 48 hours. Check the current municipal timetable.',
    schedHealthUnknown: 'Timetable freshness could not be verified. Check the current municipal timetable.',
    schedHealthOutdated: 'A new timetable is available. Displayed times have not updated yet.',
    schedCurrentSources: 'Current municipal timetables',
    schedUnavailable: 'This timetable is currently unavailable. Check the municipality’s website for current times.',
    navSched: 'Timetables', navPlanner: 'Plan', navStops: 'Stops',
    
  },
};

// ── Taxi estimate ───────────────────────────────────────────────────────────
// Çanakkale taxi tariff: 100 ₺ açılış (opening) + 50 ₺/km, with a 200 ₺
// "kısa mesafe / indi-bindi" minimum fare. (A real home→airport trip billed
// ~400 ₺, which matches: 100 + ~5.7 km × 50 ≈ 385 ₺.) Idle waiting (4 ₺/min)
// isn't part of a point-to-point estimate. Fare = max(minimum, açılış + km×rate).
export const TAXI_TARIFF = {
  openTL:    100,  // taksimetre açılış
  perKmTL:   50,   // kilometre başı
  minimumTL: 200,  // kısa mesafe (indi-bindi) minimum ücret
};

export function _taxiEstimate(distM, durSec) {
  const km = distM / 1000;
  const fare = Math.max(TAXI_TARIFF.minimumTL, TAXI_TARIFF.openTL + km * TAXI_TARIFF.perKmTL);
  return { km, min: Math.round(durSec / 60), tl: Math.round(fare / 5) * 5 }; // fare rounded to nearest 5 ₺
}

// ── Valhalla client + circuit breaker ───────────────────────────────────────
// Every spatial call (walk matrix, walk route, taxi drive route) goes through
// ONE free public host with no SLA. Without memory of failure, a dead/slow host
// costs a full timeout on every call, on every plan, for the whole session. The
// breaker fixes that: after VALHALLA_FAIL_THRESHOLD consecutive failures it
// short-circuits to null (no network) for VALHALLA_COOLDOWN_MS, so callers fall
// straight to their haversine fallback instead of stalling.
export const VALHALLA_HOST = 'https://valhalla1.openstreetmap.de';

export function haversine(la1,lo1,la2,lo2) {
  const R=6371000,r=Math.PI/180,dL=(la2-la1)*r,dO=(lo2-lo1)*r;
  const a=Math.sin(dL/2)**2+Math.cos(la1*r)*Math.cos(la2*r)*Math.sin(dO/2)**2;
  return R*2*Math.atan2(Math.sqrt(a),Math.sqrt(1-a));
}

// Returns estimated minutes to wait for the next bus at the boarding stop,
// Normalise a route code for schedule lookup: strip leading Ç before a digit.
// This makes "Ç960" match the PDF key "960 KEPEZ..." and vice-versa.
export function schedCodeNorm(c) { return c.toUpperCase().replace(/^Ç(?=\d)/, ''); }

// kentkart marks express variants with a code suffix — "11K-E", "Ç3EKS",
// "ÇT3E" — while the PDF distinguishes them only by an "EKSPRES" token in the
// route name. Returns the normalised base code ("11K", "3", "ÇT3"), or null for
// a regular code.
export function expressBase(code) {
  return schedCodeNorm(code).match(/^(.+?)(?:-E|EKS|(?<=\d)E)$/)?.[1] ?? null;
}

// Match on the base code; an express path takes only an EKSPRES block and a
// regular path only a regular one. Express variants the PDF has no block for
// (Ç9EKS …) must resolve to nothing rather than print the regular bus's times.
export function findSchedEntry(dayData, routeCode) {
  if (!dayData) return null;
  // Timetables from the municipality site are keyed by the line's own code.
  const exact = Object.values(dayData).find(r => r?.code === routeCode);
  if (exact) return exact;
  const xb = expressBase(routeCode), base = xb ?? schedCodeNorm(routeCode);
  const key = Object.keys(dayData).find(k =>
    schedCodeNorm(k.split(' ')[0]) === base && /EKSPRES/i.test(k) === !!xb);
  return key ? dayData[key] : null;
}

// Pick which PDF direction (dir0/dir1) belongs to the user's kentkart path.
// PDF blocks are labelled by their DEPARTURE terminal (the origin you board at —
// the app only adds a decorative "→"). So a path's block is the one whose label
// matches where the path STARTS; the other block's label matches where it ends.
// We score "aligned vs inverted" from BOTH endpoints — symmetric, so the two kk
// directions always agree on orientation (never collapse both onto one block) —
// and fall back to the usual kk dirN ↔ PDF dirN index alignment on a tie.
//   e.g. Ç9: path Otogar→Halkbahçesi starts at OTOGAR ⇒ the "OTOGAR" block.
//        Ç7: path PARK17→Esenler starts at PARK17 ⇒ the "PARK 17 EVLERİ" block.
export function pickSchedDir(schedEntry, path) {
  if (!schedEntry || !path) return null;
  // The site's timetables are matched to the network's directions when they
  // are built: a direction without its own table has no timetable.
  if (hasYon(schedEntry)) {
    const dir = ['dir0', 'dir1'].find(d => String(schedEntry[d]?.yon) === String(path.direction));
    return dir && (schedEntry[dir].times?.length || (schedEntry[dir].trips || []).some(t => t.from)) ? dir : null;
  }
  const has = d => schedEntry[d] && (schedEntry[d].times || []).length;
  const def = String(path.direction) === '1' ? 'dir1' : 'dir0';   // usual kk dirN ↔ PDF dirN
  const oth = def === 'dir0' ? 'dir1' : 'dir0';
  // Generic terminal suffixes are not evidence of a match. In particular,
  // ARDES YURDU and NUSRAT YURDU must never match through "YURDU" alone.
  const normStr = s => foldTr(s).toUpperCase()
    .replace(/\b(?:YURDU|YURT|DURAGI|DURAK|KYK)\b/g, '').replace(/[^A-Z0-9]/g, '');
  const names = arr => arr.map(s => normStr(s.stopName)).filter(x => x.length >= 4);
  const stops = path.busStopList || [];
  const O = names(stops.slice(0, 4));  // where this path STARTS (its departure terminal)
  const D = names(stops.slice(-4));    // where this path ENDS
  // MIN_LABEL is 3, not 4: "SSK" is a real block label (Ç3), and disqualifying it
  // silently zeroed BOTH of that block's scores. Ç3 then tied 1–1 (its only point
  // coming from a spurious "YURDU" run shared by "ARDES YURDU" and "KIZ YETİŞTİRME
  // YURDU") and fell through to the index-alignment tie-break — handing kk-dir0,
  // which departs ARDES YURDU, the SSK block: the opposite direction's timetable.
  // 3 is the floor that admits SSK while still excluding 2-char noise like "Ç1",
  // which `stop.includes(l)` would match almost anywhere.
  const MIN_LABEL = 3;
  const m = (dir, list) => {
    const l = normStr(schedEntry[dir]?.label);
    if (l.length < MIN_LABEL) return false;
    return list.some(stop => {
      if (stop.includes(l) || l.includes(stop)) return true;
      for (let i = 0; i + 5 <= l.length; i++) if (stop.includes(l.slice(i, i + 5))) return true;
      return false;
    });
  };
  // Block labelled by departure terminal: this path's block ↔ its ORIGIN, the
  // other ↔ its DESTINATION (= the other path's origin).
  const aligned  = (m(def, O) ? 1 : 0) + (m(oth, D) ? 1 : 0);
  const inverted = (m(oth, O) ? 1 : 0) + (m(def, D) ? 1 : 0);
  const pick = inverted > aligned ? oth : def;
  return has(pick) ? pick : (pick === def ? oth : def);
}

const hasYon = e => e?.dir0?.yon != null || e?.dir1?.yon != null;

// Departures that leave from the path's first stop (see schedTripsForPath).
export function schedTimesForPath(schedEntry, path) {
  if (!schedEntry) return [];
  const dir = pickSchedDir(schedEntry, path);
  if (dir) return schedTripsForPath(schedEntry, path).filter(t => t.start === 0).map(t => t.time);
  if (hasYon(schedEntry)) return [];
  // Fallback: merge both directions if we can't determine the mapping
  return [...(schedEntry.dir0?.times || []), ...(schedEntry.dir1?.times || [])];
}

// A direction's departures for display: those from its terminal and the trips
// that start at another stop (an evening section, a village trip).
export const schedDepartures = block => [...new Set([...(block?.times || []),
  ...(block?.trips || []).filter(t => t.from).map(t => t.time)])].sort((a, b) => _tmMin(a) - _tmMin(b));

// How well a timetable stop name names a kentkart stop: 3 identical, 2 one
// contains the other, 1 every word of the name is in the stop's (a word may
// be cut short, a number may be left out), 0 not at all. One generic word
// ("KEPEZ") only names a short stop name, never every stop that contains it.
const _stopWords = s => foldTr(s).toUpperCase()
  .replace(/\b(?:YURDU|YURT|DURAGI|DURAK|KYK|VARIS|KALKIS)\b/g, ' ').replace(/[^A-Z0-9]+/g, ' ').trim();
export function _stopNameScore(name, stopName) {
  const a = _stopWords(name), b = _stopWords(stopName);
  const ca = a.replace(/ /g, ''), cb = b.replace(/ /g, '');
  if (!ca || !cb) return 0;
  if (ca === cb) return 3;
  // The stop's whole name inside the timetable's (HÜSEYİN ELBİ YURT ~ ELBİ KYK),
  // or the timetable's inside a stop name of at most two words (İSKELE ~ İSKELE 2).
  if (Math.min(ca.length, cb.length) >= 4 && (ca.includes(cb) || (cb.includes(ca) && b.split(' ').length <= 2))) return 2;
  const words = a.split(' ').filter(w => w.length >= 3 && !/^\d+$/.test(w)), stop = b.split(' ');
  const named = w => stop.some(s => s.length >= 3 && (s.startsWith(w) || w.startsWith(s)));
  return words.length && words.every(named) && (words.length >= 2 || stop.length <= 2) ? 1 : 0;
}
// Index of the stop a timetable name refers to, from `from` on: the best match,
// and for a trip's end the last of a run of stops with that name, or the
// path's own end when it matches as well (DARDANOS: ÇOMÜDARDANOS, not the
// DARDANOS CAMİİ before it).
export function _stopIndex(stops, name, from = 0, end = false) {
  let best = -1, score = 0;
  for (let i = from; i < stops.length; i++) {
    const s = _stopNameScore(name, stops[i]?.stopName);
    if (s > score) { best = i; score = s; }
    else if (end && s && s === score && (i === best + 1 || i === stops.length - 1)) best = i;
  }
  return best;
}

// The stops of every path that a timetable name names exactly, per path cache.
const _namedStops = new WeakMap();
function _stopsNamed(name, pathCache) {
  let byName = _namedStops.get(pathCache);
  if (!byName) _namedStops.set(pathCache, byName = new Map());
  if (!byName.has(name)) byName.set(name, pathCache.flatMap(pe =>
    (pe.path?.busStopList || []).filter(s => _stopNameScore(name, s.stopName) === 3)));
  return byName.get(name);
}
// A name this path does not use can still be one of its stops: the stop of
// that name on another route, across the road from one of this path's
// (ESKİ HASTANE on Ç4's other direction is HALKBAHÇESİ's other side).
function _stopIndexNear(stops, name, from, pathCache) {
  let best = -1, bestM = TRANSFER_CROSS_ROAD_M;
  for (const s of _stopsNamed(name, pathCache)) for (let i = from; i < stops.length; i++) {
    const m = haversine(+s.lat, +s.lng, +stops[i].lat, +stops[i].lng);
    if (m <= bestM) { best = i; bestM = m; }
  }
  return best;
}

// The trips of the timetable direction that serves `path`, placed on it.
// `time` is the printed clock at the trip's first stop; `mins` (service-day
// frame) is when it would have left the path's first stop, so `mins +
// _travelToStopMins(stop)` is when the bus reaches any stop it serves;
// `start`..`end` are the indexes of the stops it serves. The timetable lists
// trips that start elsewhere (`from`, with their later timed `stops`) or end
// early (`to`). A trip that meets none of this path's stops is left out: the
// timetable still lists it, but no stop is ever shown a bus that never comes.
// `day` puts `mins` on the service day that many days after today (+1440 each).
export function schedTripsForPath(schedEntry, path, pathCache = _pathCache, day = 0) {
  const dir = schedEntry && pickSchedDir(schedEntry, path), stops = path?.busStopList || [];
  if (!dir || !stops.length) return [];
  const block = schedEntry[dir], last = stops.length - 1, out = [], minOf = t => _tmMin(t) + day * 1440;
  const indexOf = (name, from = 0, end = false) => {
    const i = _stopIndex(stops, name, from, end);
    return i >= 0 ? i : _stopIndexNear(stops, name, from, pathCache);
  };
  // An end this path does not name is where the path ends.
  const endOf = (trip, start) => { const i = trip?.to ? indexOf(trip.to, start, true) : -1; return i >= 0 ? i : last; };
  // Buses that leave together run as far as the furthest of them.
  const ends = new Map();
  for (const trip of (block.trips || []).filter(t => !t.from)) ends.set(trip.time, Math.max(ends.get(trip.time) ?? 0, endOf(trip, 0)));
  for (const time of block.times || []) out.push({ time, mins: minOf(time), start: 0, end: ends.get(time) ?? last });
  for (const trip of (block.trips || []).filter(t => t.from)) {
    let start = indexOf(trip.from), at = trip.time;
    for (const [name, time] of start < 0 ? trip.stops || [] : []) {
      start = indexOf(name);
      if (start >= 0) { at = time; break; }
    }
    if (start < 0) continue;
    const end = endOf(trip, start);
    if (end > start) out.push({ time: trip.time, mins: minOf(at) - _travelToStopMins(stops[start], minOf(at)), start, end });
  }
  return out.sort((a, b) => a.mins - b.mins);
}

// Path-origin minutes of the trips that serve stop `boardIdx` and stay on to
// `alightIdx`, ascending: the `times` the board/wait helpers below expect.
export const _tripMinsAt = (trips, boardIdx, alightIdx = boardIdx) =>
  trips.filter(t => t.start <= boardIdx && alightIdx <= t.end).map(t => t.mins);

// ── Trip planner ────────────────────────────────────────────────────────────
// One clean pass. Real PEDESTRIAN walk distances (Valhalla matrix) decide which
// stops are reachable from the origin and to the destination; transfers use
// straight-line distance (they are short by construction, and road-routing a
// short hop like crossing a street is unreliable). Direct and 1-transfer trips
// compete in a single ETA ranking — a transfer must beat a direct by more than
// TRANSFER_PENALTY_MIN to outrank it. Trips whose walks fit walkRadius are shown
// first; only if none do we fall back to long-walk trips (≤3×), flagged.
export const MINS_PER_STOP = 1.5;

export const MAX_WAIT_MIN = 240;            // drop trips whose next bus is >4h out (schedule wrapped)

export const TRANSFER_WALK_MAX_M = 400;     // max straight-line walk for a transfer between two stops

export const TRANSFER_PENALTY_MIN = 10;     // a transfer must save >this vs a direct to rank above it

export const NEAREST_STOP_MARGIN_MIN = 10;  // a bus the nearest stops never see must save this much to send you to other stops

export const TRANSFER_ETA_TOLERANCE_MIN = 5; // (B) transfers within this of the fastest are "equally fast" — then shortest walk wins

export const TRANSFER_CROSS_ROAD_M = 60;    // (C) a transfer walk ≤ this is a "cross the road" hop, preferred outright

export const WALK_RELAX_MULT = 3;           // long-walk fallback radius = walkRadius × this

export const WALK_DETOUR_FACTOR = 1.35;     // real walk ≈ straight-line × this; applied to haversine fallbacks

export const MAX_NEAR_STOPS = 70;           // cap stops sent to one walk matrix

export const GUIDED_ARRIVE_M = 35;          // guided: within this of a stop = "arrived" (walk/alight)

export const GUIDED_BOARDED_M = 70;         // guided: moved this far past the board stop = "you boarded"

export const REACH_GRACE_MIN = 3;           // a live bus this many mins "too soon" still counts (people speed up)

export const LIVE_RANK_MAX_FETCH = 12;      // cap on distinct route+dir live lookups per plan

export const LAST_BUS_LATE_SLACK_MIN = 30;  // a last bus this long past its scheduled time may still be running late — live decides

export const _tmMin = t => { const [h, m] = t.split(':').map(Number); return (h < 4 ? h*60+1440 : h*60) + m; };

// Raw clock minutes (0..1439) and "now" in the SAME service-day frame as _tmMin
// (early-morning h<4 maps to the tail of the operating day, +1440). Using a raw
// clock "now" against service-day-shifted departures is the bug that makes a
// 02:30 bus look like it's tomorrow at 01:42 — compare in one frame instead.
export const _clockMin = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };

// Put any raw minute value into the service-day frame (clock < 04:00 ⇒ tail of
// the operating day, +1440). Use this on the *effective* planning time so it
// also works with planOffset (plan-ahead), which is a raw delta.
export function _schedFrame(rawMin) { const c = ((rawMin % 1440) + 1440) % 1440; return c < 240 ? c + 1440 : c; }

export function _schedNow() { return _schedFrame(cityNowMins()); }

// The service day a planning minute falls on, in days after today's. Minutes in
// the service-day frame run on past its end: 1440 more is the next day's.
export const dayOffsetOf = mins => Math.floor((mins - 240) / 1440);

// Minutes until the next occurrence of HH:MM relative to the raw clock `nowRaw`.
export const _untilClock = (hhmm, nowRaw) => { const d = (_clockMin(hhmm) - nowRaw) % 1440; return d < 0 ? d + 1440 : d; };

// The next n departures, soonest first, regardless of the midnight wrap.
export function _nextTimes(times, n, nowRaw = cityNowMins()) { return times.slice().sort((a, b) => _untilClock(a, nowRaw) - _untilClock(b, nowRaw)).slice(0, n); }

// ── Recorded segment times ──────────────────────────────────────────────────
// data/segment-times.json is a model fitted on buses recorded between stops
// (the removed backend/eta_model.py, before Kentkart closed its API; see git
// history). It is frozen now: nothing records new data. For each route
// direction, base[k] is the learned minutes from stop k to stop k+1, scaled by
// the hour and day type. A route uses it only where it was validated against
// the timetable offsets (use: true); elsewhere, and for any segment with too
// few samples, the offsets decide, then MINS_PER_STOP.
//   segment k minutes = base[k] * dayFactors[day type][hour]
//                       * partFactors[weekday|weekend][part[k]][hour]
// Day type is that of the service day (00:00-03:59 counts as the day before).
let _seg = null;                 // { dayFactors, day: fixed day type or null }
const _segOf = new WeakMap();    // busStopList → model route
const _segAt = new WeakMap();    // stop → { stops, idx }
const _segCache = new WeakMap(); // model route → Map(key → cumulative minutes)

// Attach the model to the paths it was fitted on: the same stop sequence.
// The model is keyed by Kentkart's route codes ("960|0"); the network now
// names lines the municipality site's way ("Ç960"), with the same stop ids,
// so the sequence alone identifies a direction. `day` fixes the day type
// ('Mon-Thu', 'Fri', 'Sat', 'Sun'), for tests; by default it is the service
// day of the minute asked about.
// One spelling for a line code across the old and new sources: "Ç11K Ekspres",
// "11K-E" and "11KEKS" are all 11KX; "ÇT3E" and "ÇT3 Ekspres" are T3X.
export const _segCode = code => String(code || '').toLocaleUpperCase('tr').replace(/\s+/g, '')
  .replace(/^Ç/, '').replace(/(EKSPRES|EKS|-E)$/, 'X').replace(/(\d)E$/, '$1X');

export function setSegmentModel(model, paths = _pathCache, { day = null } = {}) {
  _seg = model?.routes && model.dayFactors ? { dayFactors: model.dayFactors, day } : null;
  if (!_seg) return 0;
  // A model route fits a path of the same line that calls at the same stops in
  // the same order. Its key is "code|dir" in the old Kentkart spelling (11K-E,
  // Ç3EKS), so codes are compared by _segCode.
  const bySeq = new Map();
  for (const [key, r] of Object.entries(model.routes)) {
    if (r?.use && r.stops?.length) bySeq.set(_segCode(key.split('|')[0]) + '@' + r.stops.join(','), r);
  }
  let n = 0;
  for (const pe of paths) {
    const p = pe.path || pe, st = p.busStopList || [];
    const r = bySeq.get(_segCode(p.displayRouteCode) + '@' + st.map(s => String(s.stopId)).join(','));
    if (!r) continue;
    _segOf.set(st, r);
    st.forEach((stop, idx) => _segAt.set(stop, { stops: st, idx }));
    n++;
  }
  return n;
}

let _segToday = {};              // { hour, dow }: today's service day, looked up once an hour
function _segDay(atMins) {
  if (_seg.day) return _seg.day;
  const hour = Math.floor(Date.now() / 3600000);
  if (_segToday.hour !== hour) _segToday = { hour, dow: todayParts().dayOfWeek };
  const w = ((_segToday.dow + dayOffsetOf(atMins)) % 7 + 7) % 7;
  return w === 5 ? 'Fri' : w === 6 ? 'Sat' : w === 0 ? 'Sun' : 'Mon-Thu';
}

// Minutes from stop `from` to every later stop for a bus leaving it at `atMins`
// (service-day frame). Each segment is scaled by the hour the bus reaches it.
// Cached per 10-minute start slot.
function _segCumulative(stops, r, from, atMins) {
  const day = _segDay(atMins), slot = Math.round(atMins / 10);
  let cache = _segCache.get(r);
  if (!cache) _segCache.set(r, cache = new Map());
  const key = day + '|' + from + '|' + slot;
  let cum = cache.get(key);
  if (cum) return cum;
  const dayF = _seg.dayFactors[day], partF = r.partFactors[day === 'Sat' || day === 'Sun' ? 'weekend' : 'weekday'];
  cum = new Float64Array(stops.length);
  let total = 0;
  for (let k = from; k < stops.length - 1; k++) {
    let base = r.base[k];
    if (base == null) {
      const gap = (+stops[k + 1].arrival_offset - +stops[k].arrival_offset) / 60;
      base = gap > 0 ? gap : MINS_PER_STOP;
    }
    const hour = Math.floor(((slot * 10 + total) % 1440 + 1440) % 1440 / 60);
    total += base * (dayF?.[hour] ?? 1) * (partF?.[r.part[k]]?.[hour] ?? 1);
    cum[k + 1] = total;
  }
  if (cache.size > 2000) cache.clear();
  cache.set(key, cum);
  return cum;
}

// Minutes from a trip's terminal departure until the bus reaches a stop.
// `atMins` (service-day frame) is about when the bus gets there, for the
// recorded model's hour factors; without it, now. Otherwise the timetable's
// GTFS arrival_offset (seconds), or a flat per-stop estimate when the offset is
// missing/zero (some routes ship no offset data).
export function _travelToStopMins(stop, atMins = _schedNow()) {
  const at = _seg && stop && _segAt.get(stop), r = at && _segOf.get(at.stops);
  if (r) {
    // The bus is on the road before it gets there: start the hour factors one
    // run earlier.
    const first = _segCumulative(at.stops, r, 0, atMins)[at.idx];
    return _segCumulative(at.stops, r, 0, atMins - first)[at.idx];
  }
  return _offsetTravelMins(stop);
}

// The same for a bus known to leave its terminal at `depMins`.
export function _travelFromTerminal(stop, depMins) {
  const at = _seg && stop && _segAt.get(stop), r = at && _segOf.get(at.stops);
  return r ? _segCumulative(at.stops, r, 0, depMins)[at.idx] : _offsetTravelMins(stop);
}

function _offsetTravelMins(stop) {
  const arr = +(stop && stop.arrival_offset);
  if (arr > 0) return arr / 60;
  const seq = parseInt(stop && stop.seq) || 0;
  return Math.max(0, seq - 1) * MINS_PER_STOP;
}

// Ride time (minutes) between two stop indices on a path, for a bus leaving the
// board stop at about `atMins` (service-day frame; default now): the recorded
// model where it applies, else arrival at the alight minus departure from the
// board from GTFS offsets (seconds). Falls back to flat per-stop when offsets
// are absent or non-monotonic. Index 0 is the terminal, whose offsets are
// legitimately 0.
export function _rideMins(stops, boardIdx, alightIdx, atMins = _schedNow()) {
  const r = _seg && _segOf.get(stops);
  if (r) return alightIdx > boardIdx ? _segCumulative(stops, r, boardIdx, atMins)[alightIdx] : 0;
  const bd = stops[boardIdx], al = stops[alightIdx];
  const arr = +(al && al.arrival_offset);
  let dep = +(bd && bd.departure_offset);
  if (!(dep > 0)) dep = +(bd && bd.arrival_offset) || 0;
  if (arr > 0 && arr > dep && (dep > 0 || boardIdx === 0)) return (arr - dep) / 60;
  return Math.max(0, alightIdx - boardIdx) * MINS_PER_STOP;
}

// Next-departure wait at a stop, evaluated from `fromMins`, using a path's
// pre-sorted terminal-departure minutes. `travelToBoardMins` is how long after
// the terminal departure the bus reaches the boarding stop (from GTFS offsets).
// Returns minutes to wait. 20 = schedule unknown but route is live; large =
// wrapped to tomorrow. `nextDay` returns the next service day's minutes (+1440)
// for that wrap; by default the same timetable again. Infinity = no bus then either.
export function _waitFromTimes(times, travelToBoardMins, fromMins, nextDay = () => times.map(t => t + 1440)) {
  if (!times.length) return 20;
  const a = _earliestBoardAt(times, travelToBoardMins, fromMins) ?? _earliestBoardAt(nextDay(), travelToBoardMins, fromMins);
  return a == null ? Infinity : Math.max(0, Math.round(a - fromMins));
}

// Arrive-by (backward) selection. `times` are pre-sorted ascending terminal
// departures in the service-day frame, so the latest feasible bus is found by
// scanning from the end. Returns the bus-at-stop minute (departure + travel)
// within [earliestAtStop, latestAtStop], or null when no bus fits — exact
// (unrounded), so deadline comparisons don't drift.
export function _latestBoardAt(times, travelToStopMins, latestAtStop, earliestAtStop) {
  for (let i = times.length - 1; i >= 0; i--) {
    const a = times[i] + travelToStopMins;
    if (a <= latestAtStop && a >= earliestAtStop) return a;
  }
  return null;
}

// Forward twin of _latestBoardAt: the first bus-at-stop minute ≥ earliestAtStop,
// or null. Unlike _waitFromTimes this neither rounds nor wraps to tomorrow —
// arrive-by chaining needs the exact same-day minute.
export function _earliestBoardAt(times, travelToStopMins, earliestAtStop) {
  for (const t of times) {
    const a = t + travelToStopMins;
    if (a >= earliestAtStop) return a;
  }
  return null;
}

// True when the next catchable departure is the LAST of the operating day (no
// later same-day departure). `times` are pre-sorted terminal-departure minutes.
export function _isLastSefer(times, travelToBoardMins, fromMins) {
  if (!times.length) return false;
  for (let i = 0; i < times.length; i++)
    if (times[i] + travelToBoardMins >= fromMins) return i === times.length - 1;
  return false; // all gone / wrapped to tomorrow — that trip is already dropped
}

// Seferler: today's LAST trips of a schedule entry that may still be on the
// road once every departure has left. Per path of the entry, the last
// departure + the full run time is when that bus should finish; up to
// LAST_BUS_LATE_SLACK_MIN after that it may still be running late, which only
// live data can settle (lastBusRunning). `nowMins` is in the service-day
// frame. Returns [{ time, dir, path, onSchedule }], one per direction block +
// time.
export function lastTripsOnRoad(entry, paths, nowMins) {
  const found = new Map();
  for (const p of paths) {
    const st = p.busStopList || [], trips = schedTripsForPath(entry, p);
    if (!st.length || !trips.length) continue;
    // The last trip may start or end away from the path's terminals.
    const last = trips.reduce((a, b) => (b.mins > a.mins ? b : a));
    const leaves = last.mins + _travelFromTerminal(st[last.start], last.mins), end = last.mins + _travelFromTerminal(st[last.end], last.mins);
    if (leaves > nowMins || nowMins >= end + LAST_BUS_LATE_SLACK_MIN) continue;
    const dir = pickSchedDir(entry, p), key = dir + '|' + last.time;
    if (!found.has(key) || end > found.get(key).end) found.set(key, { time: last.time, dir, path: p, end });
  }
  return [...found.values()].map(({ time, dir, path, end }) => ({ time, dir, path, onSchedule: nowMins < end }));
}

// Is such a last trip still running? Live decides when it answered (`buses` =
// that route+direction's live list, [] = none out); null = live unavailable,
// so the schedule decides.
export const lastBusRunning = (onRoad, buses) => (buses ? buses.length > 0 : onRoad.onSchedule);

// ── Live bus positions ──────────────────────────────────────────────────────
// The municipality's API (ulasim.canakkale.bel.tr/api/hatlar/<slug>/araclar)
// lists each line's buses: { id, yon (direction), lat, lng, aci (heading, 0 =
// unknown), engelli, isaretli }. It sends no CORS headers, so the browser
// reads it through the live-proxy/ Cloudflare Worker at LIVE_API_BASE. Empty
// = live tracking off: every caller then falls back to the timetable.
export const LIVE_API_BASE = 'https://17hatsefer-live.kaangultekin.net';
export const LIVE_REFRESH_MS = 15000;
// Positions older than this are shown as such (faded, with their age): a
// line's last answer is kept through upstream hiccups, by the worker and here.
export const LIVE_STALE_MS = 40000;
// An answer older than this was the worker's last one, served at once while it
// fetches a fresh one (stale-while-revalidate): worth asking again shortly.
export const LIVE_FRESH_MS = 12000;
// Seconds since the oldest of these buses' positions was read; null = unknown.
// A line's list carries its own `seenAt` too, so an empty one has an age.
export function liveAgeSec(buses, now = Date.now()) {
  const seen = [buses?.seenAt, ...(buses || []).map(b => b.seenAt)].filter(Number.isFinite);
  return seen.length ? Math.max(0, Math.round((now - Math.min(...seen)) / 1000)) : null;
}
const LIVE_TIMEOUT_MS = 8000;     // the worker gives up on the municipality after 6 s
const LIVE_BATCH = 20;
const LIVE_OFF_ROUTE_M = 150;    // farther than this from its direction's shape = not on the route
const LIVE_AT_STOP_M = 40;       // within this of a stop along the shape = at it
const LIVE_TERMINAL_M = 60;      // this close past the first stop = still at the terminal

let _liveBase = LIVE_API_BASE.replace(/\/+$/, '');
export const liveEnabled = () => !!_liveBase;
export const setLiveApiBase = base => { _liveBase = (base || '').replace(/\/+$/, ''); _liveCache.clear(); _liveLastGood.clear(); };

const _liveCache = new Map();    // slug → { at, promise → araclar[] | null }
const _liveLastGood = new Map(); // slug → { at, list }: the line's last real answer
const LIVE_HOLD_MS = 45000;      // a failed refresh shows that answer while it is this young
const LIVE_FAIL_REUSE_MS = 2000; // a failure is reused this long (not maxAgeMs): retry soon

// The vehicles of several lines, batched through the worker: Map(slug →
// vehicles[] | null). null = unknown (live off, offline, the line failed) —
// never throws, so every caller degrades to the timetable. Answers younger
// than maxAgeMs are reused (failures for LIVE_FAIL_REUSE_MS), so a dead
// worker is not asked again on every paint but a hiccup is retried soon. The municipality now and then drops a request:
// a line that answered within LIVE_HOLD_MS keeps that answer through it
// rather than flashing "could not load".
export async function fetchLiveLines(slugs, { fetchImpl = globalThis.fetch, maxAgeMs = 8000, now = Date.now() } = {}) {
  const want = [...new Set(slugs.filter(Boolean))];
  if (!_liveBase) return new Map(want.map(s => [s, null]));
  const missing = want.filter(s => !(_liveCache.get(s)?.at > now - maxAgeMs));
  for (let i = 0; i < missing.length; i += LIVE_BATCH) {
    const chunk = missing.slice(i, i + LIVE_BATCH);
    const batch = (async () => {
      const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), LIVE_TIMEOUT_MS);
      try {
        const r = await fetchImpl(_liveBase + '/api/araclar?hatlar=' + chunk.map(encodeURIComponent).join(','), { signal: ctrl.signal, cache: 'no-store' });
        if (!r.ok) return null;
        const body = await r.json();
        // Stamp each answer with when its positions were read, on this
        // device's clock: the worker says how old they are (its `now` - `at`).
        for (const v of Object.values(body?.hatlar || {}))
          if (v && Number.isFinite(v.at)) v.seenAt = now - Math.max(0, (Number.isFinite(body.now) ? body.now : v.at) - v.at);
        return body?.hatlar || null;
      } catch { return null; } finally { clearTimeout(timer); }
    })();
    for (const s of chunk) {
      const entry = { at: now };
      _liveCache.set(s, entry);
      entry.promise = batch.then(h => {
        if (Array.isArray(h?.[s]?.araclar)) {
          const seenAt = h[s].seenAt ?? now, list = Object.assign(h[s].araclar.map(v => ({ ...v, seenAt })), { seenAt });
          _liveLastGood.set(s, { at: now, list });
          return list;
        }
        entry.at = Math.min(entry.at, now - maxAgeMs + LIVE_FAIL_REUSE_MS);
        const held = _liveLastGood.get(s);
        return held && now - held.at < LIVE_HOLD_MS ? held.list : null;
      });
    }
  }
  const lists = await Promise.all(want.map(s => _liveCache.get(s).promise));
  return new Map(want.map((s, i) => [s, lists[i]]));
}

// A path's shape in local metres with its running length, and where each of
// its stops sits along it (in order, so a route that passes the same corner
// twice puts each stop on its own pass). Cached per path.
const _shapes = new WeakMap();
function _shape(path) {
  let sh = _shapes.get(path);
  if (sh) return sh;
  const pts = (path.pointList || []).map(p => [+p.lat, +p.lng]).filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b));
  const stops = path.busStopList || [];
  if (pts.length < 2) for (const s of stops) pts.push([+s.lat, +s.lng]);
  const lat0 = pts[0]?.[0] ?? 40.15, kx = Math.cos(lat0 * Math.PI / 180) * 111320, ky = 110540;
  const xy = ([a, b]) => [b * kx, a * ky];
  const P = pts.map(xy), cum = [0];
  for (let i = 1; i < P.length; i++) cum.push(cum[i - 1] + Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]));
  sh = { P, cum, xy, pts, stopAlong: [] };
  // All stops are placed together: in order, with the least distance beyond
  // 30 m of each one's nearest pass, on the earliest such pass. (One by one,
  // a stop nearer to a later pass would drag every stop after it along.)
  const n = P.length - 1, m = n > 0 ? stops.length : 0;
  const at = stops.map(s => _projections(sh, xy([+s.lat, +s.lng])));
  const back = (k, i) => Math.max(0, at[k - 1][i].along - at[k][i].along - 20);   // stop k behind the one before, on the same segment
  const total = [], rest = [];   // the least cost of stops k.. with k on segment i; on i or later
  for (let k = m - 1; k >= 0; k--) {
    const best = Math.min(...at[k].map(h => h.off));
    total[k] = new Float64Array(n); rest[k] = new Float64Array(n + 1).fill(Infinity);
    for (let i = n - 1; i >= 0; i--) {
      total[k][i] = Math.max(0, at[k][i].off - best - 30) + (k + 1 < m ? Math.min(total[k + 1][i] + back(k + 1, i), rest[k + 1][i + 1]) : 0);
      rest[k][i] = Math.min(total[k][i], rest[k][i + 1]);
    }
  }
  for (let k = 0, i = 0, from = 0; k < stops.length; k++) {
    if (m && (k === 0 || total[k][i] + back(k, i) > rest[k][i + 1])) {
      if (k > 0) i++;
      while (total[k][i] > rest[k][i]) i++;
    }
    if (m) from = Math.max(from, at[k][i].along);
    sh.stopAlong.push(from);
  }
  _shapes.set(path, sh);
  return sh;
}
// The nearest point to `q` on each segment of the shape, in order.
function _projections(sh, q) {
  const hits = [];
  for (let i = 0; i < sh.P.length - 1; i++) {
    const [ax, ay] = sh.P[i], [bx, by] = sh.P[i + 1], dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, ((q[0] - ax) * dx + (q[1] - ay) * dy) / len2)) : 0;
    hits.push({ along: sh.cum[i] + t * Math.sqrt(len2), off: Math.hypot(q[0] - (ax + t * dx), q[1] - (ay + t * dy)), bearing: (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360 });
  }
  return hits;
}
// Nearest point of the shape to `q`: { along, off, bearing }. Among the
// passes within 30 m of the nearest, the one heading the way the bus is
// (`heading`, degrees; null = unknown), then the earliest.
function _project(sh, q, { minAlong = -Infinity, heading = null } = {}) {
  const hits = _projections(sh, q).filter(h => h.along >= minAlong);
  if (!hits.length) return null;
  const best = Math.min(...hits.map(h => h.off));
  const near = hits.filter(h => h.off <= best + 30);
  const turn = h => { const d = Math.abs(((h.bearing - heading) % 360 + 540) % 360 - 180); return d; };
  const along = heading == null ? near : near.filter(h => turn(h) <= 75);
  return (along.length ? along : near).sort((a, b) => a.along - b.along)[0];
}

// The direction a vehicle is on. The feed's own (`yon`) lags on lines whose
// two directions share most of their stops in reverse order: a ÇT1 bus kept
// the trip it had finished for half an hour, until it reached a stop only one
// direction calls at. So each bus's moves are followed across answers: one
// that moves backwards along its own direction and forwards along the other,
// away from both directions' ends, is on the other until the feed agrees (or
// it nears an end). Without a move yet, or the other direction, `yon` stands.
const LIVE_DIR_MOVE_M = 60;   // a move shorter than this says nothing (GPS jitter)
const LIVE_DIR_END_M = 250;   // this near a direction's ends, the feed's direction stands
const _liveTracks = new Map();        // "slug|id" → { lat, lng, dir }
const _liveDirOf = new WeakMap();     // vehicle → its direction, decided once per answer
export const _resetLiveTracks = () => _liveTracks.clear();
function _liveDir(v, path) {
  if (_liveDirOf.has(v)) return _liveDirOf.get(v);
  const yon = String(v.yon), key = path?.slug + '|' + v.id, lat = +v.lat, lng = +v.lng;
  const paths = path?.slug ? _pathCache.map(pe => pe.path).filter(p => p?.slug === path.slug) : [];
  const own = paths.find(p => String(p.direction) === yon), other = paths.find(p => String(p.direction) !== yon);
  const prev = _liveTracks.get(key);
  // A correction holds while the feed still says what it said then; once the
  // feed changes its direction, its new one stands.
  let dir = prev && prev.dir !== prev.yon && prev.yon === yon ? prev.dir : yon;
  const nearEnd = (p, g) => { const sh = _shape(p), h = _project(sh, sh.xy([g.lat, g.lng])); return !h || h.off > LIVE_OFF_ROUTE_M || h.along < LIVE_DIR_END_M || h.along > sh.cum[sh.cum.length - 1] - LIVE_DIR_END_M; };
  if (!own || !other) dir = yon;
  else if (nearEnd(own, v) && nearEnd(other, v)) dir = yon;   // at an end (or off both routes): the feed's word
  else if (prev && haversine(prev.lat, prev.lng, lat, lng) >= LIVE_DIR_MOVE_M) {
    const go = [prev, { lat, lng }];
    const heading = (Math.atan2((lng - prev.lng) * Math.cos(lat * Math.PI / 180), lat - prev.lat) * 180 / Math.PI + 360) % 360;
    const along = p => {
      if (go.some(g => nearEnd(p, g))) return null;
      const sh = _shape(p), [a, b] = go.map(g => _project(sh, sh.xy([g.lat, g.lng]), { heading }));
      return b.along - a.along;
    };
    const dOwn = along(own), dOther = along(other);
    if (dOwn != null && dOther != null && dOwn < -LIVE_DIR_MOVE_M / 2 && dOther > LIVE_DIR_MOVE_M / 2) dir = String(other.direction);
    // Forward along its own and not along the other: the feed is right. (Where
    // both directions run the same way, as round ÇT1's campus, a move says
    // nothing and the last decision holds.)
    else if (dOwn != null && dOwn > LIVE_DIR_MOVE_M / 2 && !(dOther > LIVE_DIR_MOVE_M / 2)) dir = yon;
  }
  if (!prev || haversine(prev.lat, prev.lng, lat, lng) >= LIVE_DIR_MOVE_M) _liveTracks.set(key, { lat, lng, dir, yon });
  else if (prev.dir !== dir || prev.yon !== yon) _liveTracks.set(key, { ...prev, dir, yon });
  if (_liveTracks.size > 500) _liveTracks.delete(_liveTracks.keys().next().value);
  _liveDirOf.set(v, dir);
  return dir;
}

// A line's vehicles placed on one of its directions: the ones heading that
// way, each with the stop it is at or last passed (`stopId`, `stopIdx`), how
// far it is toward the next one (`frac`), `atStop`, `atTerminal` (waiting at
// the first stop: its departure is the timetable's to tell) and `onRoute`
// (false = farther than LIVE_OFF_ROUTE_M from the shape; such a bus is drawn
// but never counted as approaching). null in, null out.
export function liveBusesOnPath(path, vehicles) {
  if (!vehicles) return null;
  const stops = path?.busStopList || [];
  const withAge = list => (Number.isFinite(vehicles.seenAt) && (list.seenAt = vehicles.seenAt), list);
  if (!stops.length) return withAge([]);
  const sh = _shape(path), A = sh.stopAlong;
  const num = x => typeof x === 'number' ? x : typeof x === 'string' && x.trim() ? Number(x) : NaN;
  return withAge(vehicles.filter(v => Number.isFinite(num(v.lat)) && Number.isFinite(num(v.lng)) && _liveDir(v, path) === String(path.direction)).map(v => {
    const heading = +v.aci ? +v.aci : null;
    const hit = _project(sh, sh.xy([+v.lat, +v.lng]), { heading });
    const along = hit ? hit.along : 0, onRoute = !!hit && hit.off <= LIVE_OFF_ROUTE_M;
    let idx = 0;
    for (let i = 0; i < A.length; i++) if (A[i] <= along + LIVE_AT_STOP_M) idx = i;
    const next = A[idx + 1], atStop = Math.abs(along - A[idx]) <= LIVE_AT_STOP_M;
    const frac = atStop || next == null || next <= A[idx] ? 0 : Math.max(0, Math.min(1, (along - A[idx]) / (next - A[idx])));
    return {
      id: String(v.id ?? ''), busLabel: String(v.id ?? ''), lat: +v.lat, lng: +v.lng, heading,
      accessible: !!v.engelli, stopId: onRoute ? stops[idx].stopId : null, stopIdx: onRoute ? idx : -1,
      frac, atStop: onRoute && atStop, atTerminal: onRoute && idx === 0 && along <= A[0] + LIVE_TERMINAL_M, onRoute, along,
      seenAt: Number.isFinite(v.seenAt) ? v.seenAt : null,
    };
  }));
}

// Where a rider is along a ride from stop `bi` to `ai`, by the same measure
// as a live bus (liveBusesOnPath): the stop they are at or last passed
// (`idx`), how far on to the next (`frac`), `atStop`, `along` (metres along
// the shape). Off the route (poor GPS) → the nearest stop, `onRoute` false.
export function ridePosition(path, pos, bi, ai) {
  const stops = path?.busStopList || [];
  if (!pos || bi < 0 || ai < bi || !stops[ai]) return null;
  const sh = _shape(path), A = sh.stopAlong;
  const hit = _project(sh, sh.xy([pos.lat, pos.lng]), { minAlong: A[bi] - LIVE_AT_STOP_M });
  if (!hit || hit.off > LIVE_OFF_ROUTE_M || hit.along > A[ai] + LIVE_OFF_ROUTE_M) {
    let idx = bi, best = Infinity;
    for (let i = bi; i <= ai; i++) { const d = haversine(pos.lat, pos.lng, +stops[i].lat, +stops[i].lng); if (d < best) { best = d; idx = i; } }
    return { idx, frac: 0, atStop: best <= LIVE_AT_STOP_M, along: A[idx], onRoute: false };
  }
  let idx = bi;
  for (let i = bi; i <= ai; i++) if (A[i] <= hit.along + LIVE_AT_STOP_M) idx = i;
  const atStop = Math.abs(hit.along - A[idx]) <= LIVE_AT_STOP_M, next = A[idx + 1];
  const frac = atStop || idx >= ai || next == null || next <= A[idx] ? 0 : Math.max(0, Math.min(1, (hit.along - A[idx]) / (next - A[idx])));
  return { idx, frac, atStop, along: hit.along, onRoute: true };
}

// The live bus a rider is on: the one just behind them along the route (its
// position is older than their GPS: up to RIDE_BUS_BEHIND_M behind, or
// RIDE_BUS_AHEAD_M ahead). The one picked before (`prevId`) is kept while it
// is within twice that (a slow feed lags further). null = none fits.
export const RIDE_BUS_BEHIND_M = 800, RIDE_BUS_AHEAD_M = 250;
export function rideBus(buses, along, prevId = null) {
  if (!Number.isFinite(along)) return null;
  const within = (b, k) => b.onRoute && Number.isFinite(b.along)
    && b.along <= along + k * RIDE_BUS_AHEAD_M && b.along >= along - k * RIDE_BUS_BEHIND_M;
  const kept = prevId != null && (buses || []).find(b => b.id === prevId && within(b, 2));
  return kept || (buses || []).filter(b => within(b, 1))
    .sort((a, b) => Math.abs(a.along - along) - Math.abs(b.along - along))[0] || null;
}

// Live buses of several paths, aligned with them: [buses[] | null].
export async function _fetchLiveBuses(paths, opts) {
  const lists = await fetchLiveLines(paths.map(p => p.slug), opts);
  return paths.map(p => liveBusesOnPath(p, lists.get(p.slug) ?? null));
}

// Minutes until a live bus reaches stop `toIdx`, from where it is now.
export function _liveMinsTo(stops, bus, toIdx, nowMins = _schedNow()) {
  if (!bus?.onRoute || bus.stopIdx < 0 || bus.stopIdx > toIdx) return null;
  if (bus.stopIdx === toIdx) return bus.atStop ? 0 : null;
  const first = _rideMins(stops, bus.stopIdx, toIdx, nowMins);
  const seg = bus.frac ? _rideMins(stops, bus.stopIdx, bus.stopIdx + 1, nowMins) : 0;
  return Math.max(0, first - bus.frac * seg);
}

// The live buses still to reach stop `toIdx`, nearest first, each with
// `stopsAway` and `minsAway`. A bus waiting at the first stop leaves when the
// timetable says, so it is left to the timetable (except at that stop).
export function liveApproaching(stops, buses, toIdx, nowMins = _schedNow()) {
  return (buses || []).filter(b => b.onRoute && b.stopIdx >= 0 && b.stopIdx < toIdx && !(b.atTerminal && toIdx > 0))
    .map(b => ({ ...b, stopsAway: toIdx - b.stopIdx, minsAway: _liveMinsTo(stops, b, toIdx, nowMins) }))
    .sort((a, b) => a.minsAway - b.minsAway);
}

// Wait (minutes, from when you reach the stop) for the soonest LIVE bus that
// is approaching the board stop AND that you can still catch — a bus arriving
// up to REACH_GRACE_MIN before you get there still counts (people hurry).
// Returns Infinity when no live bus is catchable. For a direct trip callers take
// min(schedule, live): live can only lower its wait, never raise it.
export function _liveBoardWaitMins(stops, boardIdx, buses, nowMins, arriveAtStopMins) {
  if (!buses || !buses.length || boardIdx < 0) return Infinity;
  let best = Infinity;
  for (const b of liveApproaching(stops, buses, boardIdx, nowMins)) {
    const arrival = nowMins + b.minsAway;
    if (arrival >= arriveAtStopMins - REACH_GRACE_MIN) best = Math.min(best, arrival);
  }
  return best === Infinity ? Infinity : Math.max(0, best - arriveAtStopMins);
}

// ── Pure helpers (mirrored in tests) ──
// Within `m` metres of a point with .lat/.lng (string or number)?
export function withinM(pos, pt, m) {
  if (!pos || !pt) return false;
  return haversine(pos.lat, pos.lng, parseFloat(pt.lat), parseFloat(pt.lng)) <= m;
}

// Moved past the board stop toward the next stop (boarding auto-detect)?
export function movedPast(pos, boardStop, nextStop, m) {
  if (!pos || !boardStop) return false;
  const dB = haversine(pos.lat, pos.lng, parseFloat(boardStop.lat), parseFloat(boardStop.lng));
  if (dB <= m) return false;
  if (!nextStop) return true;
  const dN = haversine(pos.lat, pos.lng, parseFloat(nextStop.lat), parseFloat(nextStop.lng));
  return dN < dB;
}

// The board→alight PORTION of a route's road shape (not the whole line), as
// [lat, lng] points: routeSliceCoords(path, boardIdx, alightIdx), cut where the
// two stops sit along the shape. The older form, (pointList, board, alight)
// with stops, cuts at the points nearest them, which on a looping shape can
// belong to another pass.
export function routeSliceCoords(pointList, board, alight) {
  if (pointList && !Array.isArray(pointList)) {
    const { pts, cum, stopAlong } = _shape(pointList), from = stopAlong[board], to = stopAlong[alight];
    if (!(from <= to)) return [];
    const at = d => {
      const i = Math.max(1, cum.findIndex(c => c >= d)), t = (d - cum[i - 1]) / (cum[i] - cum[i - 1] || 1);
      return [0, 1].map(k => pts[i - 1][k] + (pts[i][k] - pts[i - 1][k]) * t);
    };
    return [at(from), ...pts.filter((_, i) => cum[i] > from && cum[i] < to), at(to)];
  }
  if (!pointList || !pointList.length || !board || !alight) return [];
  const near = (lat, lng) => {
    let bi = 0, bd = Infinity;
    for (let i = 0; i < pointList.length; i++) {
      const d = haversine(lat, lng, parseFloat(pointList[i].lat), parseFloat(pointList[i].lng));
      if (d < bd) { bd = d; bi = i; }
    }
    return bi;
  };
  let i1 = near(parseFloat(board.lat), parseFloat(board.lng));
  let i2 = near(parseFloat(alight.lat), parseFloat(alight.lng));
  if (i1 > i2) { const t = i1; i1 = i2; i2 = t; }
  return pointList.slice(i1, i2 + 1).map(p => [parseFloat(p.lat), parseFloat(p.lng)]);
}

// Is the current step's arrival condition satisfied at this position?
export function guidedStepMet(step, pos) {
  if (step.type === 'WALK' || step.type === 'TRANSFER') return withinM(pos, step.to, GUIDED_ARRIVE_M);
  if (step.type === 'WAIT') {
    const next = step.boardIdx >= 0 ? step.stops[step.boardIdx + 1] : null;
    return movedPast(pos, step.boardStop, next, GUIDED_BOARDED_M);
  }
  if (step.type === 'RIDE') return withinM(pos, step.alightStop, GUIDED_ARRIVE_M);
  return false;
}

// ── Dataset ─────────────────────────────────────────────────────────────────
// The parsed schedule.json / stops.json this module reasons over. Populated by
// init() (self-fetch or injection). Module-level rather than per-instance: the
// page holds exactly one dataset, and threading an instance through every call
// site would churn the whole UI for no gain. A Node consumer that needs two
// datasets at once should import the module twice (or call setSchedule between
// reads) — noted here because it is the one thing this shape gives up.
let _schedule  = null;   // schedule.json payload
let _stops     = null;   // stops.json payload
let _pathCache = [];     // stops.json .paths

export const getSchedule  = () => _schedule;
export const getStops     = () => _stops;
export const getPathCache = () => _pathCache;
export const setSchedule  = d => { _schedule = d; };
export const setStops     = d => { _stops = d; };
export const setPathCache = p => { _pathCache = p || []; };

// Where init() self-fetches data from when the caller doesn't inject or override.
// Points at the deployed site so `import(...core.js); await init();` just works.
export const DEFAULT_BASE_URL = 'https://17hatsefer.kaangultekin.net';

// Load the dataset. Every argument is optional:
//   init()                        → fetch both from DEFAULT_BASE_URL
//   init({ baseUrl })             → fetch both from your own host
//   init({ schedule, stops })     → inject pre-parsed data, zero I/O (ui.js + tests)
// Injection wins per-dataset, so init({ schedule }) still fetches stops.
export async function init({ baseUrl, schedule, stops, fetchImpl, signal } = {}) {
  const f = fetchImpl || globalThis.fetch;
  const base = baseUrl || DEFAULT_BASE_URL;
  const at = p => new URL(p, base).href;

  if (schedule) _schedule = schedule;
  else {
    // Cache-bust like the page does, so a stale CDN copy can't pin the schedule.
    const r = await f(at('data/schedule.json?_=' + Date.now()), { cache: 'no-store', signal });
    if (!r.ok) throw new Error('schedule.json: HTTP ' + r.status);
    _schedule = await r.json();
  }
  if (stops) _stops = stops;
  else {
    const r = await f(at('data/stops.json'), { signal });
    if (!r.ok) throw new Error('stops.json: HTTP ' + r.status);
    _stops = await r.json();
  }
  _pathCache = _stops?.paths || [];
  return { schedule: _schedule, stops: _stops, pathCache: _pathCache };
}

export function getActiveSchedule() {
  return scheduleForDay(_schedule?.schedules, todayParts());
}

export function getActiveRoutes() { return getActiveSchedule()?.routes || {}; }

// The same for the service day `n` days after today's (0 = today).
export function routesForDayOffset(n) {
  return scheduleForDay(_schedule?.schedules, todayParts(new Date(Date.now() + n * 86400000)))?.routes || {};
}

// Where a leg boards and alights on its path: indices into busStopList, alight
// after board. A loop route calls at a stop twice; the pair is then the
// shortest ride (the bus passes the board stop again before the alight stop).
// { bi: -1, ai: -1 } when the path does not run from one to the other.
export function legStopIdx(path, boardId, alightId) {
  let best = { bi: -1, ai: -1 }, board = -1;
  (path?.busStopList || []).forEach((s, i) => {
    if (board >= 0 && String(s.stopId) === String(alightId) && (best.bi < 0 || i - board < best.ai - best.bi)) best = { bi: board, ai: i };
    if (String(s.stopId) === String(boardId)) board = i;
  });
  return best;
}

// i18n: core owns the dictionary, the caller owns where the language lives
// (ui.js keeps it in localStorage-backed SETTINGS). Returns a t() with the exact
// same (key, vars) signature the ~200 existing call sites already use.
export const createT = getLang => (key, vars) => {
  const dict = STR[getLang()] || STR.tr;
  let s = dict[key];
  if (s == null) s = STR.tr[key];
  if (s == null) return key;
  if (vars) for (const k in vars) s = s.split('{' + k + '}').join(vars[k]);
  return s;
};

export const WALK_ROUTE_TIMEOUT_MS = 5000;

export const VALHALLA_FAIL_THRESHOLD = 2;       // consecutive failures before tripping

export const VALHALLA_COOLDOWN_MS = 60_000;     // skip the host for this long once tripped

export const _vbreak = { fails: 0, downUntil: 0 };

// Single POST path for every Valhalla endpoint. Returns parsed JSON, or null on
// timeout/failure. While the breaker is tripped it returns null *without touching
// the network*, so a dead/slow host stops costing a timeout on every call.
export async function _valhallaPost(path, body, timeoutMs = WALK_ROUTE_TIMEOUT_MS) {
  if (Date.now() < _vbreak.downUntil) return null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const r = await fetch(VALHALLA_HOST + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!r.ok) throw 0;
    _vbreak.fails = 0;                    // success resets the breaker
    return await r.json();
  } catch {
    if (++_vbreak.fails >= VALHALLA_FAIL_THRESHOLD)
      _vbreak.downUntil = Date.now() + VALHALLA_COOLDOWN_MS;
    return null;
  }
}

// Real walking distance (meters) from one point to a set of stops, via Valhalla
// matrix. Returns Map(stopId → meters). Consults the persistent pair cache first
// and only matrixes the misses; falls back to detour-factored haversine per stop
// when both cache and matrix miss. `reverse` swaps direction (stops → point).
// The persistent walk-distance cache is localStorage-backed, which core must not
// touch — so it arrives as an adapter. ui.js passes its real cache (a genuine perf
// feature: repeat plans skip the Valhalla matrix); Node/tests get NULL_CACHE and
// fall back to matrix + haversine, which is exactly the uncached behaviour.
export const NULL_CACHE = { get: () => null, set: () => {} };

export async function _walkDistances(point, stops, reverse, { cache = NULL_CACHE, matrix = _walkMatrix } = {}) {
  const _walkDistGet = cache.get, _walkDistSet = cache.set;
  const ids = [...stops.keys()];
  if (!ids.length) return new Map();

  // Persistent-cache lookup. Key keeps the matrix's source→target orientation so
  // a cached value equals exactly what the matrix would have returned.
  const out = new Map();
  const missIds = [];
  for (const id of ids) {
    const s = stops.get(id);
    const cached = _walkDistGet(reverse ? [s, point] : [point, s]);
    if (cached != null) out.set(id, cached);
    else missIds.push(id);
  }

  if (missIds.length) {
    const pts = missIds.map(id => { const s = stops.get(id); return { lat: s.lat, lon: s.lng }; });
    const mx = reverse ? await matrix(pts, [{ lat: point.lat, lon: point.lng }])
                       : await matrix([{ lat: point.lat, lon: point.lng }], pts);
    missIds.forEach((id, i) => {
      const s = stops.get(id);
      let m = null;
      if (mx) m = reverse ? (mx[i] && mx[i][0]) : (mx[0] && mx[0][i]);
      if (m != null) _walkDistSet(reverse ? [s, point] : [point, s], m);  // real value → cache
      else m = haversine(point.lat, point.lng, s.lat, s.lng) * WALK_DETOUR_FACTOR; // fallback, not cached
      out.set(id, m);
    });
  }
  return out;
}

// Returns { list, relaxed } or null (after rendering an empty state). `list`
// holds direct + multi-leg trip objects matching the renderer's expected shape.
// Plan every direct + one-transfer trip between two points, ranked by total ETA.
//
//   planTrips(origin, dest, opts) -> { list, relaxed } | null
//
// Return contract: `null` means CANCELLED (a newer plan superseded this one);
// an empty result is `{ list: [], relaxed: false }`. The single-file version
// conflated the two by returning null for both — it could, because it rendered
// the empty state itself. That DOM work now belongs to the caller, so the two
// cases have to be distinguishable.
//
// opts:
//   pathCache   route/stop paths           (default: the dataset from init())
//   dayData     active schedule routes     (default: the dataset from init(), for nowMins's day)
//   settings    { walkRadius, walkSpeedMpm }
//   nowMins     service-day frame minutes  (caller owns "now" — it depends on planOffset).
//               Not wrapped: 1440 more is the next service day (dayOffsetOf), and
//               every clock on the returned trips is in this same frame.
//   arriveByMins service-day frame minutes: plan BACKWARD so every trip lands by
//               this deadline (latest catchable bus per route). null = forward.
//   live        consult live buses         (false when planning ahead; off without LIVE_API_BASE)
//   walkCache   { get, set } adapter       (localStorage in the page, NULL_CACHE in Node)
//   fetchLive / walkMatrix                 injectable for tests (fetchLive: paths → [buses | null])
//   isCancelled () => boolean              preserves the caller's generation semantics
export async function planTrips(origin, dest, {
  pathCache = _pathCache,
  nowMins = _schedNow(),
  dayData = routesForDayOffset(dayOffsetOf(nowMins)),
  settings = SETTINGS_DEFAULTS,
  arriveByMins = null,
  live = true,
  walkCache = NULL_CACHE,
  fetchLive = _fetchLiveBuses,
  walkMatrix = _walkMatrix,
  isCancelled = () => false,
} = {}) {
  const O = { lat: origin.lat, lng: origin.lng };
  const D = { lat: dest.lat,   lng: dest.lng };
  const W = settings.walkRadius, MAXW = W * WALK_RELAX_MULT;
  const walkMins = m => m / settings.walkSpeedMpm;
  // Live-suppression contract: current bus positions only help when planning
  // for NOW. Core owns the arrive-by half (it can see arriveByMins); callers
  // planning ahead via a future nowMins own the other half and must pass
  // live:false (ui.js's findRoutes does, via !planningAhead()). Core cannot
  // enforce that half itself — comparing nowMins to "now" misfires across the
  // 04:00 service-day rollover.
  if (arriveByMins != null) live = false;

  // Usable paths with pre-sorted schedule times (skip paths with no timetable
  // today). Student lines (OGR…) count like any other once they have one.
  const usable = [], day = dayOffsetOf(nowMins), nextDayData = routesForDayOffset(day + 1);
  for (const pe of pathCache) {
    const p = pe.path, st = p.busStopList || [];
    if (!st.length) continue;
    const entry = findSchedEntry(dayData, p.displayRouteCode);
    if (!entry) continue;
    let next = null;   // the next day's trips, placed only when a wait wraps to them
    usable.push({
      p, route: pe.route, st, code: p.displayRouteCode,
      trips: schedTripsForPath(entry, p, pathCache, day),
      nextTimes: (bi, ai) => _tripMinsAt(next ??= schedTripsForPath(findSchedEntry(nextDayData, p.displayRouteCode), p, pathCache, day + 1), bi, ai),
    });
  }

  // Distinct stops within the relaxed radius (haversine) of origin / dest — a
  // superset of everything reachable, since real walk ≥ straight-line. Capped to
  // the nearest MAX_NEAR_STOPS so the matrix stays small.
  const collect = (lat, lng) => {
    const m = new Map();
    for (const u of usable) for (const s of u.st) {
      if (m.has(s.stopId)) continue;
      const dd = haversine(lat, lng, +s.lat, +s.lng);
      if (dd <= MAXW) m.set(s.stopId, { lat: +s.lat, lng: +s.lng, d: dd });
    }
    return new Map([...m.entries()].sort((a,b)=>a[1].d-b[1].d).slice(0, MAX_NEAR_STOPS));
  };
  const originStops = collect(O.lat, O.lng);
  const destStops   = collect(D.lat, D.lng);

  // Real pedestrian walk distances (2 matrix calls, in parallel).
  const [boardWalk, alightWalk] = await Promise.all([
    _walkDistances(O, originStops, false, { cache: walkCache, matrix: walkMatrix }),
    _walkDistances(D, destStops, true, { cache: walkCache, matrix: walkMatrix }),
  ]);
  if (isCancelled()) return null;

  const candidates = [];
  const relays = new Map(); // forward transfer → { underWay, after }, for the live pass

  // ── Direct trips ──────────────────────────────────────────────────────────
  // Board the stop NEAREST the origin, then alight at the stop nearest the
  // destination that the bus reaches after it. We do NOT minimise total ETA
  // here: doing so would trade a longer walk for a shorter ride and send you
  // past the closest stop to one farther along the route, which nobody wants —
  // people walk to the nearest stop and accept the extra stops on the bus. If
  // the nearest stop has no reachable alight after it (wrong direction), fall
  // through to the next-nearest board. Only trips that call at both stops
  // count, so the pair is the nearest that a trip serves in time (an evening
  // section turns back before the stop nearest you); failing that, the
  // nearest any trip serves, for the late-bus rule below.
  for (const u of usable) {
    const boards = [];
    for (let i = 0; i < u.st.length; i++) {
      const w = boardWalk.get(u.st[i].stopId);
      if (w != null && w <= MAXW) boards.push({ i, w });
    }
    boards.sort((a, b) => a.w - b.w);
    const inTime = (times, pair) => {
      const boardArr = nowMins + walkMins(pair.bw), travel = _travelToStopMins(u.st[pair.bi], arriveByMins ?? boardArr);
      if (arriveByMins == null) return _waitFromTimes(times, travel, boardArr, () => u.nextTimes(pair.bi, pair.ai)) < MAX_WAIT_MIN;
      const latestAtBoard = arriveByMins - _rideMins(u.st, pair.bi, pair.ai, arriveByMins) - walkMins(pair.aw);
      return _latestBoardAt(times, travel, latestAtBoard, boardArr) != null;
    };
    let served = null;
    const inTimePairs = [];   // nearest first
    for (const b of boards) {
      const alights = [];
      for (let j = b.i + 1; j < u.st.length; j++) {
        const w = alightWalk.get(u.st[j].stopId);
        if (w != null && w <= MAXW) alights.push({ j, w });
      }
      alights.sort((a, b) => a.w - b.w);
      const again = boards.filter(x => x.i > b.i && u.st[x.i].stopId === u.st[b.i].stopId);
      for (const a of alights) {
        // A loop that calls at the board stop again before the alight stop: board then.
        const pair = { bi: again.filter(x => x.i < a.j).pop()?.i ?? b.i, bw: b.w, ai: a.j, aw: a.w };
        // A timetable whose trips all miss the pair means no bus, not an unknown schedule.
        const times = _tripMinsAt(u.trips, pair.bi, pair.ai);
        if (u.trips.length && !times.length) continue;
        served ||= pair;
        if (u.trips.length && inTime(times, pair)) inTimePairs.push(pair);
      }
      if (served && !u.trips.length) break;
    }
    let chosen = inTimePairs[0] || served;
    if (!chosen) continue;
    // A bus the nearest stops never see (an evening section, a short turn)
    // wins when it gets you there NEAREST_STOP_MARGIN_MIN sooner, or in
    // arrive-by lets you leave that much later. The same bus always boards
    // and alights at the nearest stops.
    const busFor = pair => {
      const boardArr = nowMins + walkMins(pair.bw), travel = _travelToStopMins(u.st[pair.bi], arriveByMins ?? boardArr);
      const ride = _rideMins(u.st, pair.bi, pair.ai, arriveByMins ?? boardArr), serving = u.trips.filter(t => t.start <= pair.bi && pair.ai <= t.end);
      if (arriveByMins == null) {
        const trip = serving.find(t => t.mins + travel >= boardArr);
        return trip && { trip, score: -(trip.mins + travel + ride + walkMins(pair.aw)) };
      }
      const latest = arriveByMins - ride - walkMins(pair.aw);
      const trip = [...serving].reverse().find(t => t.mins + travel >= boardArr && t.mins + travel <= latest);
      return trip && { trip, score: trip.mins + travel - walkMins(pair.bw) };
    };
    const near = inTimePairs.length > 1 && busFor(chosen), nearest = chosen;
    let best = near;
    for (const pair of near ? inTimePairs.slice(1) : []) {
      const alt = busFor(pair);
      if (alt && !(alt.trip.start <= nearest.bi && nearest.ai <= alt.trip.end) &&
          alt.score >= near.score + NEAREST_STOP_MARGIN_MIN && alt.score > best.score) { chosen = pair; best = alt; }
    }
    const times = _tripMinsAt(u.trips, chosen.bi, chosen.ai);
    const boardArr = nowMins + walkMins(chosen.bw);
    let wait, eta, timing = null, liveOnly = false;
    if (arriveByMins != null) {
      // Backward: the LATEST bus that still lands by the deadline and that you
      // can physically reach from now. No wait to bound — you leave just in time.
      const ride = _rideMins(u.st, chosen.bi, chosen.ai, arriveByMins);
      const latestAtBoard = arriveByMins - ride - walkMins(chosen.aw);
      const busAtBoard = _latestBoardAt(times, _travelToStopMins(u.st[chosen.bi], latestAtBoard), latestAtBoard, boardArr);
      if (busAtBoard == null) continue;
      wait = 0;
      const leaveAt = busAtBoard - walkMins(chosen.bw);
      const arriveAt = busAtBoard + ride + walkMins(chosen.aw);
      eta = Math.round(arriveAt - leaveAt);
      timing = { _leaveAt: leaveAt, _arriveAt: arriveAt, _boardAt: busAtBoard };
    } else {
      const travelToBoard = _travelToStopMins(u.st[chosen.bi], boardArr);
      wait = _waitFromTimes(times, travelToBoard, boardArr, () => u.nextTimes(chosen.bi, chosen.ai));
      if (wait >= MAX_WAIT_MIN) {
        // When today's last bus has already passed the board stop (not just a
        // long gap before the next one), a late one may still be approaching.
        // Keep a recently-passed trip for the live pass to confirm (dropped
        // there if it can't); older ones are gone, which also keeps the extra
        // live lookups few.
        const lastAt = times[times.length - 1] + travelToBoard;
        if (!live || !liveEnabled() || !times.length || lastAt >= boardArr || lastAt < boardArr - LAST_BUS_LATE_SLACK_MIN) continue;
        liveOnly = true;
      }
      eta = Math.round(walkMins(chosen.bw) + wait + _rideMins(u.st, chosen.bi, chosen.ai, boardArr + wait) + walkMins(chosen.aw));
    }
    candidates.push({
      isMultiLeg: false, path: u.p, route: u.route,
      board: u.st[chosen.bi], alight: u.st[chosen.ai], boardIdx: chosen.bi, alightIdx: chosen.ai,
      walkB: Math.round(chosen.bw), walkA: Math.round(chosen.aw),
      sc: chosen.ai - chosen.bi, _wait: wait, _eta: eta, _maxWalk: Math.max(chosen.bw, chosen.aw),
      _lastBus: liveOnly || _isLastSefer(times, _travelToStopMins(u.st[chosen.bi], timing ? timing._boardAt : boardArr), timing ? timing._boardAt : boardArr),
      _bw: chosen.bw, // transient: walk metres, for the live pass
      ...(liveOnly && { _liveOnly: true }), // transient: kept only if the live pass finds the bus
      ...timing,
    });
  }

  // ── 1-transfer trips ────────────────────────────────────────────────────────
  // Pair every path reaching the origin (A) with every path reaching the dest
  // (B≠A); find a transfer where a stop on A (after boarding) is within
  // TRANSFER_WALK_MAX_M of a stop on B (before alighting). Same stopId = 0 m.
  const originPaths = usable.map(u => ({
    u, boards: u.st.map((s,i)=>({s,i,w:boardWalk.get(s.stopId)})).filter(x => x.w != null && x.w <= MAXW),
  })).filter(x => x.boards.length);
  const destPaths = usable.map(u => ({
    u, alights: u.st.map((s,i)=>({s,i,w:alightWalk.get(s.stopId)})).filter(x => x.w != null && x.w <= MAXW),
  })).filter(x => x.alights.length);
  // Board leg 1 at the closest stop on A that a bus still calls at in time,
  // and leave leg 2 at the closest stop on B that a bus still reaches in time
  // (an evening section starts or turns back away from the stop nearest you);
  // with no such stop, the closest.
  const nearest = (stops, inTime, trips) => {
    const byWalk = stops.slice().sort((a, b) => a.w - b.w);
    return (trips.length && byWalk.find(inTime)) || byWalk[0];
  };
  for (const B of destPaths) B.alight = nearest(B.alights, x => B.u.trips.some(t => {
    const at = t.mins + _travelFromTerminal(x.s, t.mins);
    return t.start < x.i && x.i <= t.end && at >= nowMins && (arriveByMins == null || at <= arriveByMins - walkMins(x.w));
  }), B.u.trips);

  for (const A of originPaths) {
    const board = nearest(A.boards, x => {
      const times = _tripMinsAt(A.u.trips, x.i), at = nowMins + walkMins(x.w), travel = _travelToStopMins(x.s, at);
      return times.length > 0 && (arriveByMins == null ? _waitFromTimes(times, travel, at, () => A.u.nextTimes(x.i)) < MAX_WAIT_MIN
        : _latestBoardAt(times, travel, arriveByMins, at) != null);
    }, A.u.trips);
    const earliestAtBoard = nowMins + walkMins(board.w);
    const travelToBoard = _travelToStopMins(board.s, earliestAtBoard);
    // Leg 1's bus must call at the board stop and stay on to the transfer stop X.
    const atX = new Map(), timesA = xi => atX.get(xi) ?? atX.set(xi, _tripMinsAt(A.u.trips, board.i, xi)).get(xi);
    const boardTimes = _tripMinsAt(A.u.trips, board.i);
    if (A.u.trips.length && !boardTimes.length) continue;
    // Forward mode boards leg 1 as soon as possible; arrive-by has no up-front
    // wait (the leg-1 bus is chosen backward from the leg-2 connection below).
    let leg1Wait = 0;
    if (arriveByMins == null) {
      leg1Wait = _waitFromTimes(boardTimes, travelToBoard, earliestAtBoard, () => A.u.nextTimes(board.i));
      if (leg1Wait >= MAX_WAIT_MIN) continue;
    }
    for (const B of destPaths) {
      if (B.u.code === A.u.code) continue;
      const alight = B.alight;
      // Collect every viable transfer point for this route pair, then choose
      // among them with the B+C rule below.
      const boardToDest = haversine(+board.s.lat, +board.s.lng, D.lat, D.lng);
      // Per-Y precompute: ride2 / travelToY (and the arrive-by "latest leg-2
      // bus" anchor, an O(times) scan) depend only on the transfer stop Y —
      // hoisted so B's timetable isn't rescanned for every (X, Y) pair.
      const yInfo = [];
      for (let yj = 0; yj < alight.i; yj++) {
        const Y = B.u.st[yj];
        // About when you reach the transfer: the model's hour factors need a time.
        const yAt = arriveByMins ?? earliestAtBoard + leg1Wait;
        const ride2 = _rideMins(B.u.st, yj, alight.i, yAt);
        const travelToY = _travelToStopMins(Y, yAt);
        const times = _tripMinsAt(B.u.trips, yj, alight.i);
        if (B.u.trips.length && !times.length) { yInfo.push(null); continue; } // no leg-2 bus calls at Y and the alight stop
        let busAtYMax = null;
        if (arriveByMins != null) {
          busAtYMax = _latestBoardAt(times, travelToY, arriveByMins - ride2 - walkMins(alight.w), -Infinity);
          if (busAtYMax == null) { yInfo.push(null); continue; } // no leg-2 bus lands by the deadline
        }
        yInfo.push({ Y, ride2, travelToY, busAtYMax, times });
      }
      const xfers = [];
      // Leg 2 once leg 1 was waited for `wait1`: when you are at Y, the wait there, the trip's ETA.
      const leg2After = (wait1, ride1, t, yj) => {
        const { ride2, travelToY, times } = yInfo[yj], atY = nowMins + walkMins(board.w) + wait1 + ride1 + walkMins(t);
        const leg2Wait = _waitFromTimes(times, travelToY, atY, () => B.u.nextTimes(yj, alight.i));
        return { atY, leg2Wait, eta: Math.round(walkMins(board.w) + wait1 + ride1 + walkMins(t) + leg2Wait + ride2 + walkMins(alight.w)) };
      };
      for (let xi = board.i + 1; xi < A.u.st.length; xi++) {
        const X = A.u.st[xi];
        // Leg 1 must make progress toward the destination — never ride past it
        // to a far terminal and double back (e.g. home → İskele → faculty).
        if (haversine(+X.lat, +X.lng, D.lat, D.lng) > boardToDest) continue;
        if (A.u.trips.length && !timesA(xi).length) continue;
        const wait1 = arriveByMins == null ? _waitFromTimes(timesA(xi), travelToBoard, earliestAtBoard, () => A.u.nextTimes(board.i, xi)) : 0;
        const ride1 = _rideMins(A.u.st, board.i, xi, arriveByMins ?? earliestAtBoard + wait1);
        if (wait1 >= MAX_WAIT_MIN) continue;
        for (let yj = 0; yj < alight.i; yj++) {
          const info = yInfo[yj];
          if (!info) continue;
          const { Y, ride2, travelToY, busAtYMax, times: timesB } = info;
          const t = (X.stopId === Y.stopId) ? 0 : haversine(+X.lat, +X.lng, +Y.lat, +Y.lng);
          if (t > TRANSFER_WALK_MAX_M) continue;
          if (arriveByMins != null) {
            // Backward chain, leg 2 → leg 1: anchor on the LATEST leg-2 bus that
            // lands by the deadline, take the latest leg-1 bus that still makes
            // that connection, then board the FIRST leg-2 bus you actually catch
            // after the transfer walk — it can only be the anchor or an earlier
            // one, so the deadline still holds.
            const busAtBoard = _latestBoardAt(timesA(xi), travelToBoard, busAtYMax - walkMins(t) - ride1, earliestAtBoard);
            if (busAtBoard == null) continue;
            const atY = busAtBoard + ride1 + walkMins(t);
            const busAtY = _earliestBoardAt(timesB, travelToY, atY);
            if (busAtY == null) continue; // unreachable: busAtYMax ≥ atY guarantees a hit
            const leg2Wait = busAtY - atY;
            if (leg2Wait >= MAX_WAIT_MIN) continue; // same absurd-transfer-wait cull as forward mode
            const leaveAt = busAtBoard - walkMins(board.w);
            const arriveAt = busAtY + ride2 + walkMins(alight.w);
            // _eta legitimately includes the mid-trip transfer wait: once you're
            // committed to leg 1 you can't leave later to avoid it.
            xfers.push({ X, xi, Y, yj, t, leg2Wait, ride1, ride2, eta: Math.round(arriveAt - leaveAt),
                         leaveAt, arriveAt, boardAt: busAtBoard, leg2BoardAt: busAtY, wait1 });
          } else {
            const { leg2Wait, eta } = leg2After(wait1, ride1, t, yj);
            if (leg2Wait >= MAX_WAIT_MIN) continue;
            xfers.push({ X, xi, Y, yj, t, leg2Wait, ride1, ride2, eta, wait1 });
          }
        }
      }
      // (B) Among transfers within TRANSFER_ETA_TOLERANCE_MIN of the fastest,
      //     time stops mattering — they're all "equally fast."
      // (C) If any of those is a "cross the road" hop (≤ TRANSFER_CROSS_ROAD_M),
      //     restrict to that tier. Within it, change buses as EARLY as possible
      //     (smallest xi, closest to the origin) — a few metres of walk don't
      //     matter, but transferring sooner (less committed to leg 1) does. This
      //     prefers Beldemiz over a marginally-shorter İl Özel İdare further on.
      //     Otherwise (no cross-road hop) fall back to the shortest walk.
      // Lowest ETA breaks remaining ties.
      let best = null;
      if (xfers.length) {
        const minEta = Math.min(...xfers.map(c => c.eta));
        const pool = xfers.filter(c => c.eta <= minEta + TRANSFER_ETA_TOLERANCE_MIN);
        const crossRoad = pool.filter(c => c.t <= TRANSFER_CROSS_ROAD_M);
        best = crossRoad.length
          ? crossRoad.reduce((a, b) => (b.xi < a.xi || (b.xi === a.xi && b.eta < a.eta)) ? b : a)
          : pool.reduce((a, b) => (b.t < a.t || (b.t === a.t && b.eta < a.eta)) ? b : a);
      }
      if (best) {
      // "From" minutes for last-bus detection: in arrive-by they're the chosen
      // buses themselves (first catchable ≥ their own arrival is that bus).
      const boardFrom = best.boardAt != null ? best.boardAt : nowMins + walkMins(board.w);
      const yFrom = best.boardAt != null
        ? best.boardAt + best.ride1 + walkMins(best.t)
        : nowMins + walkMins(board.w) + best.wait1 + best.ride1 + walkMins(best.t);
      const lastA = _isLastSefer(timesA(best.xi), _travelToStopMins(board.s, boardFrom), boardFrom);
      const lastFrom = atY => lastA || _isLastSefer(yInfo[best.yj].times, _travelToStopMins(best.Y, atY), atY);
      candidates.push({
        isMultiLeg: true, _eta: best.eta, _maxWalk: Math.max(board.w, alight.w), _lastBus: lastFrom(yFrom),
        ...(best.boardAt != null
          ? { _leaveAt: best.leaveAt, _arriveAt: best.arriveAt, _boardAt: best.boardAt, _leg2BoardAt: best.leg2BoardAt }
          : null),
        leg1: {
          path: A.u.p, route: A.u.route, board: board.s, alight: best.X, boardIdx: board.i, alightIdx: best.xi,
          walkB: Math.round(board.w), sc: best.xi - board.i, wait: best.wait1,
          ride: Math.round(best.ride1),
          _bw: board.w, // transient: walk metres, for the live pass
        },
        leg2: {
          path: B.u.p, route: B.u.route, board: best.Y, alight: alight.s, boardIdx: best.yj, alightIdx: alight.i,
          walkA: Math.round(alight.w), sc: alight.i - best.yj, wait: Math.round(best.leg2Wait),
          ride: Math.round(best.ride2),
          transferWalkM: Math.round(best.t), transferWalkMins: Math.max(0, Math.round(walkMins(best.t))),
        },
      });
      if (arriveByMins == null) {
        // The timetable's leg-1 bus: has it left its first stop by now?
        const trip = A.u.trips.find(x => x.start <= board.i && best.xi <= x.end && x.mins + travelToBoard >= earliestAtBoard);
        relays.set(candidates[candidates.length - 1], {
          underWay: !!trip && trip.mins + _travelFromTerminal(A.u.st[trip.start], trip.mins) <= nowMins,
          after: wait1 => { const r = leg2After(wait1, best.ride1, best.t, best.yj); return { ...r, lastBus: lastFrom(r.atY) }; },
        });
      }
      }
    }
  }

  // Nothing connects these two points. Empty is NOT null — null means cancelled.
  // The caller renders the empty state (it used to be painted from right here).
  if (!candidates.length) return { list: [], relaxed: false };

  // ── Live refinement ──────────────────────────────────────────────────────────
  // Fold real-time bus positions into the BOARDING wait: it becomes
  // min(scheduleWait, soonest catchable live bus). Live can only LOWER a wait, so
  // if it's missing / slow / fails — or we're planning ahead — the outcome is the
  // schedule-only result, unchanged. Leg-2 stays schedule (it boards in the
  // future, where current positions don't help), but its wait is counted again
  // from when leg 1 now gets you there. A transfer hangs on that connection, so
  // there a late leg-1 bus counts as well: when the timetable's should be on the
  // road by now, it is no nearer than the soonest one live shows. Bounded to the distinct routes
  // of the top candidates (LIVE_RANK_MAX_FETCH), plus one per live-only trip
  // (a late last bus only live can confirm); one batched request for all.
  if (live && liveEnabled()) {
    const want = new Map(); // "code|dir" → path
    for (const c of [...candidates].sort((a, b) => a._eta - b._eta)) {
      const p = c.isMultiLeg ? c.leg1.path : c.path, key = p.displayRouteCode + '|' + p.direction;
      if (!want.has(key) && (want.size < LIVE_RANK_MAX_FETCH || c._liveOnly)) want.set(key, p);
    }
    const keys = [...want.keys()];
    const lists = await fetchLive([...want.values()]);
    if (isCancelled()) return null;
    const liveMap = new Map(keys.map((k, i) => [k, lists?.[i] ?? null]));
    for (const c of candidates) {
      const leg = c.isMultiLeg ? c.leg1 : c, p = leg.path;
      const buses = liveMap.get(p.displayRouteCode + '|' + p.direction);
      if (!buses) continue;
      leg.buses = buses; // surface live buses on the card and detail
      const arriveAtStop = nowMins + walkMins(leg._bw);
      const liveWait = _liveBoardWaitMins(p.busStopList || [], leg.boardIdx, buses, nowMins, arriveAtStop);
      const schedWait = c.isMultiLeg ? c.leg1.wait : c._wait;
      const relay = relays.get(c);
      if (liveWait < schedWait || (relay?.underWay && liveWait < Infinity)) {
        // Round like the schedule wait so _eta/_wait stay whole minutes.
        const lw = Math.max(0, Math.round(liveWait));
        if (relay) {
          const { leg2Wait, eta, lastBus } = relay.after(lw);
          c.leg1.wait = lw; c.leg1._live = true;
          c.leg2.wait = Math.round(leg2Wait); c._eta = eta; c._lastBus = lastBus;
          c._missed = leg2Wait >= MAX_WAIT_MIN;
        } else {
          c._eta = Math.max(0, c._eta - (schedWait - lw));
          c._wait = lw; c._live = true; delete c._liveOnly;
        }
      }
    }
  }
  // Live-only trips whose late bus live didn't confirm (or couldn't be asked),
  // and transfers whose late leg-1 bus misses the last connection.
  for (let i = candidates.length; i--;) if (candidates[i]._liveOnly || candidates[i]._missed) candidates.splice(i, 1);


  // Redundant-transfer filter: if a single bus already makes the whole trip
  // *comfortably* (a direct whose walks fit walkRadius), drop any transfer that
  // uses that same route as a leg — you'd just ride the direct (leg1 reaches
  // dest) or board it at the origin (leg2 reaches origin) instead of changing.
  // Keyed on the REAL comfy-direct set, so it only fires when the direct is
  // genuinely convenient — a long-walk "direct" (e.g. a 1.7 km hike to the stop)
  // does NOT suppress a transfer that rides you there. This is what keeps the
  // good "ride to Beldemiz, transfer toward home" trips while killing "board ÇT3
  // then change" when ÇT3 already runs straight to the destination.
  const comfyDirectCodes = new Set(
    candidates.filter(c => !c.isMultiLeg && c._maxWalk <= W).map(c => c.path.displayRouteCode)
  );
  const kept = comfyDirectCodes.size
    ? candidates.filter(c => !c.isMultiLeg
        || (!comfyDirectCodes.has(c.leg1.path.displayRouteCode)
         && !comfyDirectCodes.has(c.leg2.path.displayRouteCode)))
    : candidates;

  // Dedupe multi-leg to one (best ETA) per route-pair so the list isn't full of
  // the same A→B with slightly different transfer points.
  const seenPair = new Map();
  const deduped = [];
  for (const c of kept) {
    if (!c.isMultiLeg) { deduped.push(c); continue; }
    const key = c.leg1.path.displayRouteCode + '|' + c.leg2.path.displayRouteCode;
    const prev = seenPair.get(key);
    if (!prev) { seenPair.set(key, c); deduped.push(c); }
    else if (c._eta < prev._eta) { deduped[deduped.indexOf(prev)] = c; seenPair.set(key, c); }
  }

  // Rank: ETA, with the transfer penalty applied to multi-leg ordering only.
  const rank = m => m._eta + (m.isMultiLeg ? TRANSFER_PENALTY_MIN : 0);
  const sorted = deduped.sort((a, b) => rank(a) - rank(b));

  // Prefer trips whose walks all fit walkRadius; only if none do, fall back to
  // long-walk trips (≤ MAXW) and flag them.
  const comfy = sorted.filter(m => m._maxWalk <= W);
  const pool = comfy.length ? comfy : sorted;
  const relaxed = !comfy.length;
  for (const m of pool) m._longWalk = m._maxWalk > W;

  return { list: pool.slice(0, 5), relaxed };
}

// ── Shareable trips: rebuild ONE exact trip from its identity ────────────────
// A share link pins a trip by what it IS — route(s)+direction, board/alight stop
// ids per leg, origin/dest coords, and an absolute planning time — rather than
// by where it happened to rank: re-running planTrips later could reorder or drop
// it from the top-5, but the identity always reconstructs to the same trip with
// the same schedule clocks. Times/waits are recomputed from the CURRENT schedule
// with the same helpers planTrips uses (core-test pins the two paths to agree),
// so a data update shifts the clocks honestly instead of showing stale ones.
//
//   spec = { origin: {lat,lng}, dest: {lat,lng},
//            legs: [{ code, dir, board, alight }]        (1 = direct, 2 = transfer) }
//   opts = { pathCache, dayData, settings, nowMins, arriveByMins } (as planTrips)
//
// Returns a match object shaped exactly like a planTrips candidate, or null when
// the trip can no longer be built (route/stop gone from the data, or no bus fits
// an arrive-by deadline) — callers should fall back to a fresh plan.
// walkB/walkA (meters) override the board/alight walk distances: the UI passes
// real road distances from the same walk-matrix machinery planTrips uses, so the
// rebuilt clocks equal the sharer's to the minute. Without them the walks fall
// back to detour-factored haversine (the planner's own no-network fallback).
export function buildTripFromSpec(spec, {
  pathCache = _pathCache,
  nowMins = _schedNow(),
  dayData = routesForDayOffset(dayOffsetOf(nowMins)),
  settings = SETTINGS_DEFAULTS,
  arriveByMins = null,
  walkB = null,
  walkA = null,
} = {}) {
  const legs = spec?.legs || [];
  if (!legs.length || legs.length > 2 || !spec.origin || !spec.dest) return null;
  const walkMins = m => m / settings.walkSpeedMpm;
  const walkM = (pt, s) => haversine(pt.lat, pt.lng, +s.lat, +s.lng) * WALK_DETOUR_FACTOR;

  // Resolve each leg's path + stop indices + sorted schedule times.
  const L = [], day = dayOffsetOf(nowMins), nextDayData = routesForDayOffset(day + 1);
  for (const lg of legs) {
    const pe = pathCache.find(pe => pe.path.displayRouteCode === lg.code
                                 && String(pe.path.direction) === String(lg.dir));
    if (!pe) return null;
    const st = pe.path.busStopList || [];
    const { bi, ai } = legStopIdx(pe.path, lg.board, lg.alight);
    if (bi < 0) return null;
    const entry = findSchedEntry(dayData, lg.code);
    // Only trips that call at both of this leg's stops; none of them means no bus.
    const trips = entry ? schedTripsForPath(entry, pe.path, pathCache, day) : [];
    const times = _tripMinsAt(trips, bi, ai);
    if (trips.length && !times.length) return null;
    const nextTimes = () => _tripMinsAt(schedTripsForPath(findSchedEntry(nextDayData, lg.code), pe.path, pathCache, day + 1), bi, ai);
    L.push({ p: pe.path, route: pe.route, st, bi, ai, times, nextTimes });
  }

  const A = L[0];
  const bw = walkB != null ? walkB : walkM(spec.origin, A.st[A.bi]);
  const earliestAtBoard = nowMins + walkMins(bw);
  const travelToBoard = _travelToStopMins(A.st[A.bi], arriveByMins ?? earliestAtBoard);

  if (L.length === 1) {
    const aw = walkA != null ? walkA : walkM(spec.dest, A.st[A.ai]);
    const ride = _rideMins(A.st, A.bi, A.ai, arriveByMins ?? earliestAtBoard);
    let wait, eta, timing = null;
    if (arriveByMins != null) {
      const busAtBoard = _latestBoardAt(A.times, travelToBoard, arriveByMins - ride - walkMins(aw), earliestAtBoard);
      if (busAtBoard == null) return null;
      wait = 0;
      const leaveAt = busAtBoard - walkMins(bw), arriveAt = busAtBoard + ride + walkMins(aw);
      eta = Math.round(arriveAt - leaveAt);
      timing = { _leaveAt: leaveAt, _arriveAt: arriveAt, _boardAt: busAtBoard };
    } else {
      wait = _waitFromTimes(A.times, travelToBoard, earliestAtBoard, A.nextTimes);
      if (wait >= MAX_WAIT_MIN) return null;
      eta = Math.round(walkMins(bw) + wait + ride + walkMins(aw));
    }
    return {
      isMultiLeg: false, path: A.p, route: A.route,
      board: A.st[A.bi], alight: A.st[A.ai], boardIdx: A.bi, alightIdx: A.ai,
      walkB: Math.round(bw), walkA: Math.round(aw),
      sc: A.ai - A.bi, _wait: wait, _eta: eta,
      _maxWalk: Math.max(bw, aw), _longWalk: Math.max(bw, aw) > settings.walkRadius,
      _lastBus: _isLastSefer(A.times, travelToBoard, timing ? timing._boardAt : earliestAtBoard),
      ...timing,
    };
  }

  // Transfer: leg 1 alight (X) → walk → leg 2 board (Y).
  const B = L[1];
  const X = A.st[A.ai], Y = B.st[B.bi];
  const t = (String(X.stopId) === String(Y.stopId)) ? 0 : haversine(+X.lat, +X.lng, +Y.lat, +Y.lng);
  const aw = walkA != null ? walkA : walkM(spec.dest, B.st[B.ai]);
  const ride1 = _rideMins(A.st, A.bi, A.ai, arriveByMins ?? earliestAtBoard);
  const ride2 = _rideMins(B.st, B.bi, B.ai, arriveByMins ?? earliestAtBoard + ride1);
  const travelToY = _travelToStopMins(Y, arriveByMins ?? earliestAtBoard + ride1);
  let leg1Wait = 0, leg2Wait, eta, timing = null, boardFrom = earliestAtBoard, yFrom;
  if (arriveByMins != null) {
    const busAtYMax = _latestBoardAt(B.times, travelToY, arriveByMins - ride2 - walkMins(aw), -Infinity);
    if (busAtYMax == null) return null;
    const busAtBoard = _latestBoardAt(A.times, travelToBoard, busAtYMax - walkMins(t) - ride1, earliestAtBoard);
    if (busAtBoard == null) return null;
    const atY = busAtBoard + ride1 + walkMins(t);
    const busAtY = _earliestBoardAt(B.times, travelToY, atY);
    if (busAtY == null) return null;
    leg2Wait = busAtY - atY;
    if (leg2Wait >= MAX_WAIT_MIN) return null;
    const leaveAt = busAtBoard - walkMins(bw), arriveAt = busAtY + ride2 + walkMins(aw);
    eta = Math.round(arriveAt - leaveAt);
    timing = { _leaveAt: leaveAt, _arriveAt: arriveAt, _boardAt: busAtBoard, _leg2BoardAt: busAtY };
    boardFrom = busAtBoard; yFrom = atY;
  } else {
    leg1Wait = _waitFromTimes(A.times, travelToBoard, earliestAtBoard, A.nextTimes);
    if (leg1Wait >= MAX_WAIT_MIN) return null;
    yFrom = nowMins + walkMins(bw) + leg1Wait + ride1 + walkMins(t);
    leg2Wait = _waitFromTimes(B.times, travelToY, yFrom, B.nextTimes);
    if (leg2Wait >= MAX_WAIT_MIN) return null;
    eta = Math.round(walkMins(bw) + leg1Wait + ride1 + walkMins(t) + leg2Wait + ride2 + walkMins(aw));
  }
  return {
    isMultiLeg: true, _eta: eta,
    _maxWalk: Math.max(bw, aw), _longWalk: Math.max(bw, aw) > settings.walkRadius,
    _lastBus: _isLastSefer(A.times, travelToBoard, boardFrom) || _isLastSefer(B.times, travelToY, yFrom),
    ...timing,
    leg1: {
      path: A.p, route: A.route, board: A.st[A.bi], alight: X, boardIdx: A.bi, alightIdx: A.ai,
      walkB: Math.round(bw), sc: A.ai - A.bi, wait: leg1Wait,
      ride: Math.round(ride1),
    },
    leg2: {
      path: B.p, route: B.route, board: Y, alight: B.st[B.ai], boardIdx: B.bi, alightIdx: B.ai,
      walkA: Math.round(aw), sc: B.ai - B.bi, wait: Math.round(leg2Wait),
      ride: Math.round(ride2),
      transferWalkM: Math.round(t), transferWalkMins: Math.max(0, Math.round(walkMins(t))),
    },
  };
}

// Valhalla one-shot distance matrix: every source→target walking distance in a
// SINGLE request. This is the speed win — instead of dozens of point-to-point
// /route calls (slow, serialized by the browser's 6-connection cap), the whole
// planner needs only ~3 matrix calls. Returns a 2D array of meters (null cell
// on failure), or null if the request fails so callers fall back to haversine.
export async function _walkMatrix(sources, targets) {
  if (!sources.length || !targets.length) return null;
  const d = await _valhallaPost('/sources_to_targets', { sources, targets, costing: 'pedestrian', units: 'kilometers' });
  const mx = d && d.sources_to_targets;
  if (!Array.isArray(mx)) return null;
  return mx.map(row => row.map(c => (c && c.distance != null) ? c.distance * 1000 : null));
}

// ── Build the ordered steps (metadata only — no geometry; the map drawing is
//    the planner's). origin/dest are {lat,lng}. Pure → unit-tested. ──
// walkSpeedMpm is the only impurity here (it lives in ui's localStorage-backed
// SETTINGS), so it's injected and defaulted to the shipped default.
// Changing buses without a walk GPS can tell (the same stop, or one within
// GUIDED_ARRIVE_M, as across the road) is no step of its own: you would be
// there on entering it, and it would never advance. The WAIT for the next bus
// carries it instead, as `transfer`: { fromStop, toStop, sameStop, walkMins }.
export function buildGuidedSteps(m, origin, dest, { walkSpeedMpm = SETTINGS_DEFAULTS.walkSpeedMpm } = {}) {
  const wMins = meters => Math.max(1, Math.round(meters / walkSpeedMpm));
  const P = s => ({ lat: parseFloat(s.lat), lng: parseFloat(s.lng) });
  const idxOf = L => L.boardIdx >= 0 ? { bi: L.boardIdx, ai: L.alightIdx } : legStopIdx(L.path, L.board.stopId, L.alight.stopId);
  const rideOf = L => { const { bi, ai } = idxOf(L); return bi >= 0 ? Math.round(_rideMins(L.path.busStopList, bi, ai)) : 0; };
  const legs = m.isMultiLeg ? [m.leg1, m.leg2] : [{ path: m.path, route: m.route, board: m.board, alight: m.alight, boardIdx: m.boardIdx, alightIdx: m.alightIdx, walkB: m.walkB, walkA: m.walkA, ride: rideOf(m) || Math.round((m.sc || 0) * MINS_PER_STOP) }];
  const steps = [];
  steps.push({ type: 'WALK', from: origin, to: P(legs[0].board), toStop: legs[0].board, walkMins: wMins(legs[0].walkB) });
  let transfer = null;
  for (let li = 0; li < legs.length; li++) {
    const L0 = legs[li];
    const stops = L0.path.busStopList || [], { bi: boardIdx, ai: alightIdx } = idxOf(L0);
    steps.push({ type: 'WAIT', path: L0.path, route: L0.route, stops, boardId: L0.board.stopId, alightId: L0.alight.stopId, boardIdx, alightIdx, boardStop: L0.board, ...(transfer && { transfer }) });
    steps.push({ type: 'RIDE', path: L0.path, route: L0.route, stops, boardId: L0.board.stopId, alightId: L0.alight.stopId, boardIdx, alightIdx, boardStop: L0.board, alightStop: L0.alight, rideMins: (L0.ride ?? rideOf(L0)) });
    const nextLeg = legs[li + 1];
    if (!nextLeg) continue;
    transfer = { fromStop: L0.alight, toStop: nextLeg.board, sameStop: (nextLeg.transferWalkM || 0) === 0, walkMins: nextLeg.transferWalkMins || 0 };
    if (!withinM(P(L0.alight), nextLeg.board, GUIDED_ARRIVE_M)) {
      steps.push({ type: 'TRANSFER', from: P(L0.alight), to: P(nextLeg.board), ...transfer });
      transfer = null;
    }
  }
  const lastLeg = legs[legs.length - 1];
  steps.push({ type: 'WALK', from: P(lastLeg.alight), to: dest, fromStop: lastLeg.alight, walkMins: wMins(lastLeg.walkA) });
  steps.push({ type: 'ARRIVED' });
  return steps;
}
