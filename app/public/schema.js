// Schemalogica: bepaalt de trainingen uit de instellingen, logs, wissels, verplaatsingen, coach-aanpassingen en het
// profiel. Eén bron voor dashboard, app en scripts. Hier horen geen persoonlijke gegevens: die staan in het profiel.
// Werkt als gewoon script (dashboard, browser) en als module-import (Worker, tests): zet alles op globalThis.Schemalogica.
(function (doel) {
  const VERSIE = '2026-12-19a'; // ophogen bij elke wijziging in dit bestand (en in de ?v= van het dashboard); de app waarschuwt als ze achterloopt
  const DAYS = ['Maandag', 'Dinsdag', 'Woensdag', 'Donderdag', 'Vrijdag', 'Zaterdag', 'Zondag'];

    function monday(d) { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() - (x.getDay() + 6) % 7); return x }
    function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x }
    function ymd(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') }
    function parseYmd(s) { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d) }
    function weeksBetween(a, b) { return Math.round((b - a) / (7 * 864e5)) }
    function weekday(s) { return (parseYmd(s).getDay() + 6) % 7 }
    function isoWeek(d) {
      const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
      t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
      return Math.ceil(((t - Date.UTC(t.getUTCFullYear(), 0, 1)) / 864e5 + 1) / 7);
    }

  // bron() geeft de actuele gegevens: { settings, logs, moves, swaps, aanpassingen, profiel }
  function maak(bron) {
    let settings, logs, moves, swaps, adjustments, F, P, PACE;
    function ververs() {
      const b = bron();
      F = b.profiel;
      if (!F || !F.tempos || !F.kracht) throw new Error('Geen schemaprofiel');
      settings = b.settings || {};
      // Het profiel kan wedstrijden en fasedata vastleggen; die winnen dan van de instellingen (zonder klikken in Instellingen)
      const vast = F.plan || {};
      if ((vast.wedstrijden || []).length) settings = { ...settings, races: vast.wedstrijden };
      for (const k of ['drempelStart', 'snelheidStart']) if (vast[k]) settings = { ...settings, [k]: vast[k] };
      logs = b.logs || {}; moves = b.moves || {}; swaps = b.swaps || {}; adjustments = b.aanpassingen || {};
      P = F.tempos;
      PACE = { I: ['I-tempo', P.i], T: ['T-tempo', P.t], R: ['R-tempo', P.r], M: ['M-tempo', P.m] };
    }
    const getLog = k => { const l = logs[k]; return l && !l.deleted ? l : null };

    // Blokken voor Garmin-workouts (veld `blokken`, alleen gebruikt door de app). Alles in seconden, zodat het ook op de loopband werkt.
    // Doel: { tempo: [s/km snel, s/km langzaam] } bij lopen, { vermogen: [% FTP laag, % FTP hoog] } bij fietsen.
    function paceRange(p) {
      const m = String(p).match(/(\d):(\d{2})(?:[–-](\d):(\d{2}))?\/km/);
      const a = +m[1] * 60 + +m[2], b = m[3] ? +m[3] * 60 + +m[4] : a;
      return a === b ? [a - 3, a + 3] : [Math.min(a, b), Math.max(a, b)];
    }
    const secKm = (km, p) => { const [a, b] = paceRange(p); return Math.round(km * (a + b) / 2) };
    const stap = (type, s, doel) => doel ? { type, s, doel } : { type, s };
    const doelTempo = p => ({ tempo: paceRange(p) });
    const doelWatt = (lo, hi) => ({ vermogen: [lo, hi] });
    // '2:30 dribbelen', '90 s dribbelen', '2 min dribbelen', '400 m dribbelen' -> seconden
    function restSec(t) {
      let m;
      if ((m = String(t).match(/^(\d+):(\d{2})/))) return +m[1] * 60 + +m[2];
      if ((m = String(t).match(/^(\d+) s/))) return +m[1];
      if ((m = String(t).match(/^(\d+) min/))) return +m[1] * 60;
      if ((m = String(t).match(/^(\d+) m /))) return secKm(+m[1] / 1000, P.easy);
      throw new Error('Onbekende rust: ' + t);
    }
    // Loopintervallen: inlopen, n × (werk, rust), uitlopen. set = '5 × 1000 m' of '4 × 2 km'
    function loopBlokken(set, key, rest) {
      const [n, len, unit] = set.match(/(\d+) × ([\d.]+) (k?m)/).slice(1);
      const km = +len / (unit === 'm' ? 1000 : 1);
      return [stap('warm', 900, doelTempo(P.easy)),
        { herhaal: +n, stappen: [stap('werk', secKm(km, PACE[key][1]), doelTempo(PACE[key][1])), stap('rust', restSec(rest), doelTempo(P.dribbel))] },
        stap('koel', 600, doelTempo(P.easy))];
    }
    // Fietsblokken: inrijden, n × (werk, rust), uitrijden tot de totale duur (minstens 5 min)
    function fietsBlokken(set, lo, hi, restMin, totMin) {
      const [n, len] = set.match(/(\d+) × (\d+) min/).slice(1).map(Number);
      const koel = Math.max(300, totMin * 60 - 900 - n * (len + restMin) * 60);
      return [stap('warm', 900, doelWatt(60, 75)),
        { herhaal: n, stappen: [stap('werk', len * 60, doelWatt(lo, hi)), stap('rust', restMin * 60, doelWatt(40, 55))] },
        stap('koel', koel, doelWatt(55, 70))];
    }
    // Lange duurloop: segmenten [km, tempo]; km null = de rest. tempo 'e' = rustig, anders een tempotekst uit P
    function langBlokken(totKm, segs) {
      const vast = segs.reduce((t, [k]) => t + (k || 0), 0);
      return segs.map(([k, t]) => {
        const km = k ?? Math.round((totKm - vast) * 10) / 10, p = t === 'e' ? P.easy : t;
        return stap(t === 'e' ? 'duur' : 'werk', secKm(km, p), doelTempo(p));
      });
    }
    const E = 'e';

    const runDur = km => Math.round(km * F.minPerKm.lang);
    const bikeSpeed = () => +settings.bikeSpeed || 30;
    const rideDur = km => Math.round(km / bikeSpeed() * 60);
    const rideKm = min => Math.round(min / 60 * bikeSpeed());

    function watts(lo, hi) { const f = +settings.ftp; return f ? ` (${Math.round(f * lo / 100)}–${Math.round(f * hi / 100)} W)` : '' }
    function mainRace() { return settings.races.find(r => r.main) || settings.races[settings.races.length - 1] }

    // Bepaalt fase, blokweek en wedstrijden voor de week die op `mon` begint
    function context(mon) {
      const m = mainRace();
      const wtr = m ? weeksBetween(mon, monday(parseYmd(m.date))) : 99;
      let phase;
      if (wtr < 0) phase = 'herstel';
      else if (wtr === 0) phase = 'race';
      else if (wtr <= 2) phase = 'taper';
      else if (wtr <= 15) phase = 'marathon';
      else if (mon < parseYmd(settings.drempelStart)) phase = 'basis';
      else if (mon < parseYmd(settings.snelheidStart)) phase = 'drempel';
      else phase = 'snelheid';
      const sinceStart = weeksBetween(parseYmd(settings.blockStart), mon);
      const bw = phase === 'marathon' ? (15 - wtr) % 4 + 1 : ((sinceStart % 4) + 4) % 4 + 1;
      const races = settings.races.filter(r => +monday(parseYmd(r.date)) === +mon);
      const prevMon = addDays(mon, -7);
      const postRace = settings.races.some(r => !r.main && r.km >= 15 && +monday(parseYmd(r.date)) === +prevMon);
      const tuneup = races.find(r => !r.main);
      const deload = bw === 4 && ['basis', 'drempel', 'snelheid', 'marathon'].includes(phase);
      const knee = !!settings.kneeUntil && ymd(mon) < settings.kneeUntil;
      return { mon, phase, bw, wtr, races, tuneup, postRace, deload, knee, cycle: Math.max(0, Math.floor(sinceStart / 4)) };
    }

    function mobility(id, title = 'Mobiliteit', dur = 10) {
      const m = F.teksten.mobiliteit;
      return { id, sport: 'mobility', title, dur, summary: m.samenvatting, details: [...m.details, dur > 10 ? m.lang : null].filter(Boolean),
        stappen: m.stappen ? [...m.stappen, dur > 10 ? m.langStap : null].filter(Boolean) : null };
    }
    function commute(id, title, easy, extra = []) {
      const [lo, hi, z] = easy ? [55, 70, 'Z1–Z2'] : [65, 75, 'Z2'];
      return { id, sport: 'bike', title, km: F.woonwerkKm, dur: rideDur(F.woonwerkKm), summary: `${F.woonwerkKm} km · ${z} ${lo}–${hi}% FTP${watts(lo, hi)}`,
        details: ['Eerste 10 min rustig inrijden.', 'Cadans 85–95 rpm.', 'Echt in de zone blijven: dit is aerobe basis, geen race.', 'Wind tegen? Accepteer een lagere snelheid, geen hogere watts.', ...extra] };
    }
    // Thuiswerkdag: geen woon-werk maar één losse rit. Zelfde id als de terugrit, zodat logs en adviezen blijven kloppen.
    const isHome = date => !!(settings.homeDates || {})[date];
    function homeRide(id, title, dur, easy, extra = []) {
      const [lo, hi, z] = easy ? [55, 70, 'Z1–Z2'] : [60, 75, 'Z2'];
      return { id, sport: 'bike', title, km: rideKm(dur), dur, summary: `${dur} min (~${rideKm(dur)} km) · ${z} ${lo}–${hi}% FTP${watts(lo, hi)}`,
        details: ['Thuiswerkdag: één losse rit voor of na het werk, of in de lunchpauze.', 'Cadans 85–95 rpm.', 'Echt in de zone blijven: dit is aerobe basis, geen race.', ...extra] };
    }
    // Geschatte afstand voor het vooringevulde feedbackveld (afgerond op 0,5 km)
    const halfKm = x => Math.round(x * 2) / 2;
    function easyRun(id, title, dur, opts = {}) {
      return { id, sport: 'run', title, dur, optional: opts.optional,
        km: halfKm(dur / (opts.pace === P.rec ? F.minPerKm.herstel : F.minPerKm.rustig)),
        summary: `${dur} min @ ${opts.pace || P.easy}${opts.strides ? ' + 6 × 20 s strides' : ''}`,
        details: [`${dur} min @ ${opts.pace || P.easy}, op gesprekstempo. ${F.teksten.rustigLopen}`, opts.strides ? `Daarna 6 × 20 s strides @ ${P.strides}, met volledig herstel.` : null, ...(opts.extra || [])].filter(Boolean) };
    }

    // Krachtsessies staan uitgeschreven in het profiel; hier wordt alleen de juiste variant gekozen
    const krachtSessie = sleutel => {
      const s = F.kracht.sessies[sleutel];
      if (!s) throw new Error('Krachtsessie ontbreekt in het profiel: ' + sleutel);
      return JSON.parse(JSON.stringify(s));
    };
    const strengthA = (sets, mode, knee) => krachtSessie(`vol-a|${sets}|${mode}|${!!knee}`);
    const strengthB = (sets, knee) => krachtSessie(`vol-b|${sets}|${!!knee}`);
    const legsSession = (sets, mode, knee) => krachtSessie(`benen|${sets}|${mode}|${!!knee}`);
    const upperPush = sets => krachtSessie(`duwen|${sets}`);
    const upperCore = sets => krachtSessie(`core|${sets}`);
    const gluteSession = (sets, knee) => krachtSessie(`bil|${sets}|${!!knee}`);

    const Q = {
      basis: { key: 'I', rest: '2:30 dribbelen', sets: [['5 × 1000 m', 62], ['6 × 1000 m', 68], ['5 × 1200 m', 68]] },
      drempel: { key: 'T', rest: '2 min dribbelen', sets: [['4 × 2 km', 65], ['3 × 3 km', 68], ['5 × 2 km', 72]] },
      snelheid: { key: 'I', rest: '2:30 dribbelen', sets: [['6 × 1000 m', 62], ['5 × 1200 m', 68], ['12 × 400 m', 55, 'R', '400 m dribbelen']] },
      marathon: { key: 'T', rest: '2 min dribbelen', sets: [['5 × 2 km', 70], ['3 × 3 km', 70], ['2 × 5 km', 72, 'T', '3 min dribbelen']] }
    };
    function quality(c) {
      let set, dur, key, rest;
      if (c.tuneup) [set, dur, key, rest] = ['4 × 1 km', 45, 'T', '2 min dribbelen'];
      else if (c.phase === 'race') [set, dur, key, rest] = ['3 × 1 km', 40, 'M', '2 min dribbelen'];
      else if (c.phase === 'taper') [set, dur, key, rest] = c.wtr === 2 ? ['4 × 2 km', 60, 'T', '2 min dribbelen'] : ['5 × 1 km', 50, 'T', '2 min dribbelen'];
      else if (c.deload) [set, dur, key, rest] = c.phase === 'basis' ? ['4 × 1600 m', 55, 'T', '90 s dribbelen'] : ['4 × 1 km', 50, 'T', '90 s dribbelen'];
      else { const q = Q[c.phase], s = q.sets[c.bw - 1]; [set, dur, key, rest] = [s[0], s[1], s[2] || q.key, s[3] || q.rest] }
      const [pl, pv] = PACE[key];
      // Afstand: herhalingen op tempo + de rest van de tijd (in-/uitlopen, dribbelpauzes) op ~5:30/km
      const [n, len, unit] = (set.match(/(\d+) × ([\d.]+) (k?m)/) || [0, 0, 0, 'km']).slice(1);
      const workKm = +n * +len / (unit === 'm' ? 1000 : 1);
      const workMin = workKm * F.minPerKm[key];
      return {
        id: 'di-iv', sport: 'run', dur, km: halfKm(workKm + Math.max(0, dur - workMin) / F.minPerKm.uitlopen), blokken: loopBlokken(set, key, rest),
        title: (c.tuneup ? 'Scherp houden · ' : key === 'I' || key === 'R' ? 'Intervallen · ' : 'Tempo · ') + set,
        summary: `@ ${pl} ${pv}, ${rest}`,
        details: [
          `15 min inlopen @ ${P.easy} + 4 × 20 s versnellingen.`,
          `${set} @ ${pv}, ${rest}.`,
          '10 min uitlopen.',
          c.tuneup ? `Wedstrijdweek (${c.tuneup.name}): kort en scherp, niet vermoeien.`
            : key === 'T' ? 'Drempel = "comfortabel zwaar": een tempo dat je 20–25 min vol zou kunnen houden.'
            : 'De laatste herhaling moet net zo snel kunnen als de eerste. Lukt dat niet, stop dan een herhaling eerder.'
        ]
      };
    }

    const marathonLr = () => ({
      15: [26, '26 km rustig', `Alles @ ${P.easy}.`],
      14: [28, '28 km, laatste 6 km @ M-tempo', `22 km @ ${P.easy}, dan 6 km @ ${P.m}.`, [[22, E], [6, P.m]]],
      13: [30, '30 km met 3 × 4 km @ M-tempo', `8 km rustig, 3 × 4 km @ ${P.m} met 1 km rustig ertussen, rest rustig.`, [[8, E], [4, P.m], [1, E], [4, P.m], [1, E], [4, P.m], [null, E]]],
      12: [22, '22 km rustig', 'Herstelweek.'],
      11: [30, '30 km met 2 × 6 km @ M-tempo', `8 km rustig, 2 × 6 km @ ${P.m} met 2 km rustig ertussen, rest rustig.`, [[8, E], [6, P.m], [2, E], [6, P.m], [null, E]]],
      10: [32, '32 km, laatste 5 km @ M-tempo', `27 km @ ${P.easy}, dan 5 km @ ${P.m}.`, [[27, E], [5, P.m]]],
      9: [30, '30 km met 14 km @ M-tempo', `8 km rustig, 14 km @ ${P.m}, 8 km uitlopen.`, [[8, E], [14, P.m], [null, E]]],
      8: [22, '22 km rustig', 'Herstelweek.'],
      7: [34, '34 km, laatste 8 km progressief naar M-tempo', `26 km @ ${P.easy}, dan 8 km steeds sneller tot ${P.m}.`, [[26, E], [2, P.opbouw1], [2, P.opbouw2], [2, P.opbouw3], [2, P.m]]],
      6: [32, '32 km met 16 km @ M-tempo', `8 km rustig, 16 km @ ${P.m}, 8 km uitlopen.`, [[8, E], [16, P.m], [null, E]]],
      5: [33, '33 km met 18 km @ M-tempo', `6 km rustig, 18 km @ ${P.m}, rest uitlopen. Generale repetitie voor voeding en schoenen.`, [[6, E], [18, P.m], [null, E]]],
      4: [24, '24 km rustig', 'Herstelweek.'],
      3: [32, '32 km met 2 × 8 km @ M-tempo', `6 km rustig, 2 × 8 km @ ${P.m} met 2 km rustig ertussen, rest uitlopen. Laatste grote training.`, [[6, E], [8, P.m], [2, E], [8, P.m], [null, E]]],
      2: [24, '24 km met 8 km @ M-tempo', `10 km rustig, 8 km @ ${P.m}, 6 km uitlopen.`, [[10, E], [8, P.m], [null, E]]],
      1: [16, '16 km met 5 km @ M-tempo', `8 km rustig, 5 km @ ${P.m}, 3 km uitlopen.`, [[8, E], [5, P.m], [null, E]]]
    });
    function longRun(c) {
      let km, desc, how, segs;
      const o = (F.langeDuurloop || {})[ymd(c.mon)]; // eenmalige bijsturing uit het profiel
      if (o) [km, desc, how, segs] = o;
      else if (c.phase === 'marathon' || c.phase === 'taper') [km, desc, how, segs] = marathonLr()[c.wtr];
      else if (c.phase === 'basis') {
        const b = Math.min(16 + 2 * c.cycle, 24);
        [km, desc, how, segs] = [
          [b, `${b} km rustig`, `Alles @ ${P.easy}.`],
          [b + 2, `${b + 2} km, laatste 4 km @ M-tempo`, `${b - 2} km @ ${P.easy}, dan 4 km @ ${P.m}.`, [[b - 2, E], [4, P.m]]],
          [Math.min(b + 3, 26), `${Math.min(b + 3, 26)} km met 2 × 5 km @ M-tempo`, `6 km rustig, 5 km @ ${P.m}, 1 km rustig, 5 km @ ${P.m}, rest uitlopen.`, [[6, E], [5, P.m], [1, E], [5, P.m], [null, E]]],
          [b - 4, `${b - 4} km rustig`, `Alles @ ${P.easy}. Herstelweek.`]
        ][c.bw - 1];
      } else if (c.phase === 'drempel') {
        [km, desc, how, segs] = [
          [22, '22 km met 3 × 3 km @ HM-tempo', `8 km rustig, 3 × 3 km @ ${P.hm} met 1 km rustig ertussen, rest uitlopen.`, [[8, E], [3, P.hm], [1, E], [3, P.hm], [1, E], [3, P.hm], [null, E]]],
          [24, '24 km, laatste 5 km @ HM-tempo', `19 km @ ${P.easy}, dan 5 km @ ${P.hm}.`, [[19, E], [5, P.hm]]],
          [24, '24 km met 2 × 5 km @ M-tempo', `6 km rustig, 2 × 5 km @ ${P.m} met 1 km rustig ertussen, rest uitlopen.`, [[6, E], [5, P.m], [1, E], [5, P.m], [null, E]]],
          [16, '16 km rustig', 'Herstelweek.']
        ][c.bw - 1];
      } else if (c.phase === 'snelheid') {
        [km, desc, how, segs] = [
          [22, '22 km rustig', `Alles @ ${P.easy}.`],
          [24, '24 km, laatste 3 km progressief', `21 km @ ${P.easy}, dan 3 km steeds sneller tot ${P.hm}.`, [[21, E], [1, P.opbouw2], [1, P.m], [1, P.hm]]],
          [24, '24 km met 2 × 5 km @ M-tempo', `6 km rustig, 2 × 5 km @ ${P.m} met 1 km rustig ertussen, rest uitlopen.`, [[6, E], [5, P.m], [1, E], [5, P.m], [null, E]]],
          [16, '16 km rustig', 'Herstelweek.']
        ][c.bw - 1];
      } else if (c.phase === 'herstel') return easyRun('za-lr', 'Rustige loop', 40, { optional: true, pace: P.rec });
      else return null;
      return {
        id: 'za-lr', sport: 'run', title: `Lange duurloop · ${km} km`, km, dur: runDur(km), summary: desc, blokken: segs ? langBlokken(km, segs) : null,
        details: [how,
          c.phase === 'marathon' || c.phase === 'taper' ? 'Oefen je racevoeding: 60–90 g koolhydraten per uur, elke 25–30 min een gel.' : 'Duurt het langer dan 90 min? Neem gels of sportdrank mee (30–60 g koolhydraten per uur).',
          'Kies een vlak parcours voor de stukken op tempo.']
      };
    }

    function raceSession(r) {
      const km = +r.km;
      const tips = km >= 40
        ? ['Ontbijt 3 uur voor de start: 2–3 g koolhydraten per kg lichaamsgewicht.', '10 min heel rustig inlopen is genoeg.', 'Eerste 5 km 2–3 s/km langzamer dan je doeltempo. Na 30 km mag je versnellen als het goed voelt.', 'Gel elke 25–30 min, begin na 30–40 min.']
        : km >= 20
          ? ['15 min inlopen + 4 versnellingen.', 'Eerste 3 km gecontroleerd, dan op schema. Vanaf 15 km alles geven.', '1 gel na ongeveer 45 min.', 'Dit is een ijkpunt: je tijd bepaalt je doeltempo voor je hoofddoel.']
          : ['20 min inlopen + 4–6 versnellingen.', 'Eerste km niet te snel: 2–3 s/km boven doeltempo.', 'Halverwege beoordelen; de laatste 2–3 km alles geven.'];
      return { id: 'race-' + r.id, sport: 'run', race: true, title: `🏁 ${r.name}`, km, dur: Math.round(km * 4.1) + 20,
        summary: `${String(km).replace('.', ',')} km${r.target ? ` · doel ${r.target}` : ''}`, details: tips };
    }

    // Fietsen ⇄ lopen wisselen (bv. bij slecht weer). Zelfde id, zodat de log en het verplaatsen blijven werken.
    // Omrekening op trainingseffect, niet op tijd: lopen belast meer, dus korter; fietsen langer.
    const r5 = x => Math.round(x / 5) * 5;
    const canSwap = s => (s.sport === 'run' || s.sport === 'bike') && !s.race && s.id !== 'shake' && !/FTP-test/.test(s.title);
    function swapSport(s) {
      const tag = { swappedFrom: s.sport, optional: s.optional };
      if (s.sport === 'bike') {
        const easy = /Z1/.test(s.summary);
        const dur = Math.min(Math.max(r5(s.dur * 0.6), 20), 60);
        return { ...easyRun(s.id, easy ? 'Herstelloop (i.p.v. fietsen)' : 'Rustige loop (i.p.v. fietsen)', dur, { pace: easy ? P.rec : P.easy,
          extra: [`Vervangt: ${s.title} (${s.dur} min). Lopen belast meer dan fietsen, dus korter.`,
            /sweet/.test(s.title) ? 'Geen sweet spot-equivalent: je loopkwaliteit zit al op dinsdag. Houd het rustig.' : null,
            /-(heen|terug)$/.test(s.id) ? 'Wissel op een woon-werkdag maar één rit naar lopen. De andere sla je over: 2 × 50 min lopen is te veel.' : null,
            'Loopband? Zet hem op 1% helling.'].filter(Boolean) }), ...tag };
      }
      const watt = (lo, hi) => `${lo}–${hi}% FTP${watts(lo, hi)}`;
      if (s.id === 'di-iv' && !/Herstel/.test(s.title)) {
        const vo2 = /^Interval/.test(s.title);
        const [set, lo, hi, rest] = vo2 ? ['5 × 4 min', 106, 115, '4 min Z1'] : ['2 × 15 min', 95, 100, '5 min Z1'];
        return { id: s.id, sport: 'bike', title: `Fiets-${vo2 ? 'intervallen' : 'drempel'} · ${set} (i.p.v. lopen)`, dur: 70, km: rideKm(70),
          blokken: fietsBlokken(set, lo, hi, vo2 ? 4 : 5, 70),
          summary: `70 min · ${set} @ ${watt(lo, hi)}, ${rest}`,
          details: [`Vervangt: ${s.title}.`, '15 min inrijden in Z2 + 3 × 1 min snel.', `${set} @ ${watt(lo, hi)}, ${rest} ertussen.`, 'Rest uitrijden in Z1–Z2. Trainer of een stuk zonder stoplichten.'], ...tag };
      }
      const long = s.id === 'za-lr';
      const dur = r5(s.dur * (long ? 1.6 : 1.4));
      const [lo, hi, z] = s.summary.includes(P.rec) ? [55, 70, 'Z1–Z2'] : [60, 75, 'Z2'];
      return { id: s.id, sport: 'bike', title: `${long ? 'Lange duurrit' : 'Duurrit'} (i.p.v. lopen)`, dur, km: rideKm(dur),
        summary: `${dur} min (~${rideKm(dur)} km) · ${z} ${watt(lo, hi)}`,
        details: [`Vervangt: ${s.title} (${s.dur} min). Fietsen belast minder, dus langer.`,
          /tempo/i.test(s.summary) ? `De tempostukken uit de loop rijd je als blokken van gelijke duur @ ${watt(80, 87)}.` : null,
          long ? 'Neem 60 g koolhydraten per uur mee.' : null,
          'Cadans 85–95 rpm.'].filter(Boolean), ...tag };
    }

    // Weekschema voor de context. Index 0 = maandag.
    function plan(c) {
      const { phase, bw, wtr, deload } = c;
      const pre = ['basis', 'drempel', 'snelheid'].includes(phase);
      const mar = phase === 'marathon';
      const w = [[], [], [], [], [], [], []];
      const home = i => isHome(ymd(addDays(c.mon, i)));
      const homeOpt = (s, opt) => { s.optional = opt; return s };

      if (phase === 'herstel') {
        w[0] = home(0) ? [homeOpt(homeRide('ma-terug', 'Thuiswerkdag · herstelrit', 45, true), true)] : [commute('ma-heen', 'Woon-werk heen', true), commute('ma-terug', 'Woon-werk terug', true)];
        w[2] = [easyRun('wo-ez', 'Herstelloop', 30, { optional: true, pace: P.rec })];
        w[3] = home(3) ? [homeOpt(homeRide('do-terug', 'Thuiswerkdag · herstelrit', 45, true), true)] : [commute('do-heen', 'Woon-werk heen', true), commute('do-terug', 'Woon-werk terug', true)];
        w[5] = [longRun(c)];
        w[6] = [mobility('zo-mob', 'Mobiliteit + foamrollen', 15)];
        return w;
      }

      // Maandag
      if (home(0)) w[0].push(homeOpt(homeRide('ma-terug', 'Thuiswerkdag · duurrit', 60, true,
        ['Vervangt de 2 × 40 km woon-werk. Houd hem rustig: morgen is je kwaliteitstraining.', 'Geen tijd? Dan liever 30 min dan niets; overslaan mag ook.']), phase === 'race'), mobility('ma-mob'));
      else w[0].push(commute('ma-heen', 'Woon-werk heen', phase === 'race'), commute('ma-terug', 'Woon-werk terug', true, ['Herstelrit voor de kwaliteitstraining van dinsdag.']), mobility('ma-mob'));

      // Dinsdag
      w[1].push(c.postRace ? easyRun('di-iv', 'Herstelloop na wedstrijd', 40, { pace: P.rec, extra: ['Benen nog moe van de wedstrijd: echt rustig, intervallen deze week overslaan.'] }) : quality(c));
      const k4 = ymd(c.mon) >= F.kracht.vanaf, kSets = deload || c.tuneup || c.postRace ? 2 : 3;
      const legs = k4 ? legsSession : strengthA;
      if (pre) w[1].push(legs(kSets, 'zwaar', c.knee));
      else if (mar) w[1].push(legs(2, wtr <= 8 ? 'licht' : 'onderhoud', c.knee));
      else if (phase === 'taper' && wtr === 2) w[1].push(legs(2, 'licht', c.knee));
      // Bovenlijf op maandag (opbouwfases) en donderdag (ook als onderhoud in het marathonblok)
      if (k4 && pre) w[0].push(upperPush(kSets));

      // Woensdag
      // Eerste basisblok korter: loopvolume geleidelijk opbouwen vanaf ~22 km/week
      const ez = mar ? [65, 70, 75, 50][bw - 1] : phase === 'taper' ? (wtr === 2 ? 50 : 40) : phase === 'race' ? 30
        : phase === 'basis' && c.cycle === 0 ? [40, 45, 50, 35][bw - 1] : [50, 55, 60, 40][bw - 1];
      w[2].push(easyRun('wo-ez', 'Rustige duurloop', ez, { strides: phase !== 'race', extra: [F.teksten.zwareBenen] }));

      // Donderdag
      const sweet = pre && !deload && !c.tuneup && !c.postRace;
      const ss = [['3 × 10 min', 88], ['3 × 12 min', 90], ['2 × 20 min', 92]][bw - 1];
      const thuNote = phase === 'race' ? ['Raceweek: liever met de trein of auto? Prima, sla de ritten dan over.'] : [];
      const thuHome = home(3);
      if (!thuHome) w[3].push(commute('do-heen', 'Woon-werk heen', phase === 'race', ['Rustig rijden, spaar je voor de rit terug.', ...thuNote]));
      const ftpTest = settings.ftpTestDate && ymd(addDays(c.mon, 3)) === settings.ftpTestDate;
      // Thuiswerkdag: de kernrit als losse rit vanaf huis, met in- en uitrijden
      const thuDur = ftpTest ? 70 : [75, 80, 80][bw - 1];
      const [thuKm, thuMin, thuPre] = thuHome ? [rideKm(thuDur), thuDur, 'Thuiswerkdag · '] : [F.woonwerkKm, rideDur(F.woonwerkKm), 'Terug · '];
      const thuInfo = thuHome ? `${thuMin} min (~${thuKm} km)` : `${F.woonwerkKm} km`;
      const thuHomeNote = thuHome ? ['Thuiswerkdag: losse rit vanaf huis (of op de trainer), voor of na het werk. Zonder woon-werkrit in de benen rij je deze frisser dan normaal.'] : [];
      w[3].push(ftpTest
        ? { id: 'do-terug', sport: 'bike', title: thuPre + 'FTP-test 20 min', km: thuKm, dur: thuMin,
            blokken: [stap('warm', 900, doelWatt(60, 75)), { herhaal: 3, stappen: [stap('werk', 60), stap('rust', 60, doelWatt(40, 55))] },
              stap('rust', 300, doelWatt(60, 75)), stap('werk', 1200), stap('koel', Math.max(300, thuMin * 60 - 900 - 360 - 300 - 1200), doelWatt(55, 70))], summary: `${thuInfo} · 20 min zo hard als je gelijkmatig volhoudt`,
            details: [...thuHomeNote, F.teksten.ftpWaarom,
              '15 min inrijden in Z2, daarna 3 × 1 min snel (100+ rpm) met 1 min rustig, dan 5 min Z2.',
              F.teksten.ftpUitvoering,
              'Rest van de rit rustig uitrijden.',
              'Vul bij "Gem./NP" het gemiddelde vermogen van die 20 min in (staat in Garmin als ronde of als "max. gemiddeld vermogen 20 min"). Je FTP is ≈ 95% daarvan: pas hem aan onder ⚙ Instellingen.'] }
        : sweet
        ? { id: 'do-terug', sport: 'bike', title: `${thuPre}sweet spot ${ss[0]}`, km: thuKm, dur: thuMin, blokken: fietsBlokken(ss[0], 88, 94, 5, thuMin), summary: `${thuInfo} · ${ss[0]} @ 88–94% FTP${watts(88, 94)}`,
            details: [...thuHomeNote, '15 min inrijden in Z2.', `${ss[0]} @ 88–94% FTP${watts(88, 94)}, met 5 min Z1 tussen de blokken.`, 'Cadans 85–95. Kies een stuk zonder stoplichten.', thuHome ? '10–15 min uitrijden in Z1–Z2.' : 'Rest van de rit in Z1–Z2.'] }
        : thuHome
        ? homeRide('do-terug', 'Thuiswerkdag · duurrit', 60, phase === 'race' || phase === 'taper', [mar ? 'Marathonblok: geen sweet spot meer, de benen zijn voor het lopen.' : 'Deze week geen blok. Alles in Z2.', ...thuNote])
        : commute('do-terug', 'Woon-werk terug', phase === 'race' || phase === 'taper', [mar ? 'Marathonblok: geen sweet spot meer, de benen zijn voor het lopen.' : 'Deze week geen blok. Alles in Z2.', ...thuNote]));
      if (phase === 'race') w[3].forEach(s => s.optional = true);
      if (k4 && (pre || (mar && wtr > 8))) w[3].push(upperCore(pre ? kSets : 2));

      // Vrijdag
      if (pre) {
        if (!c.tuneup) w[4].push(k4 ? gluteSession(kSets, c.knee) : strengthB(kSets, c.knee));
        w[4].push(easyRun('vr-rec', 'Herstelloop', 30, { optional: true, pace: P.rec, extra: ['Alleen als de benen goed voelen. Anders overslaan, dat is ook prima.'] }));
      } else if (mar || phase === 'taper') w[4].push(easyRun('vr-ez', 'Rustige loop + strides', mar && !deload ? 45 : 35, { strides: true }));
      else w[4].push(mobility('vr-mob', 'Rust / mobiliteit'));

      // Zaterdag
      const lr = longRun(c);
      if (lr) w[5].push(lr);

      // Zondag
      if (mar) w[6].push(easyRun('zo-ez', 'Herstelloop', deload ? 30 : 40, { pace: P.rec, extra: ['Rustig de benen losmaken na de lange duurloop.'] }));
      else w[6].push({ id: 'zo-rit', sport: 'bike', title: 'Herstelrit of rust', optional: true, km: rideKm(75), dur: 75, summary: `60–90 min (~${rideKm(60)}–${rideKm(90)} km) · Z1–Z2 50–70% FTP${watts(50, 70)}`,
        details: ['Optioneel. Moe na de lange duurloop? Neem dan rust.', 'Koffiestop toegestaan.',
          home(0) || home(3) ? 'Thuiswerkweek: je mist woon-werkkilometers, dus deze rit telt zwaarder. Voel je je goed, rij dan de volle 90 min.' : null].filter(Boolean) });
      w[6].push(mobility('zo-mob', 'Mobiliteit + foamrollen', 15));

      // Wedstrijden: racedag vervangen, dag ervoor shake-out, dag erna geen looptraining of kracht
      for (const r of c.races) {
        const ri = weekday(r.date);
        w[ri] = [raceSession(r)];
        if (ri > 0) w[ri - 1] = [...w[ri - 1].filter(s => s.sport === 'bike' || s.sport === 'mobility'),
          { id: 'shake', sport: 'run', title: 'Shake-out', km: 4, dur: 20, summary: '20 min heel rustig + 4 strides', details: ['20 min heel rustig, daarna 4 × 15 s versnellingen.', 'Koolhydraten aanvullen, vroeg naar bed.'] }];
        if (ri > 1) w[ri - 2] = w[ri - 2].filter(s => s.sport !== 'strength');
        if (ri < 6) w[ri + 1] = w[ri + 1].filter(s => s.sport === 'bike' || s.sport === 'mobility');
      }
      return w;
    }

    // ---- Aanpassingen van de coach ----
    // Sleutel = oorspronkelijke datum + sessie-id, net als bij swaps en moves. Bij sport en dag wint de nieuwste keuze
    // (eigen wissel/verplaatsing of die van de coach). `voor` = de sport waarvoor duur en teksten bedoeld zijn:
    // wissel je daarna zelf terug, dan vervallen die. Gelogde sessies worden nooit verwijderd.
    const adjustFor = key => (adjustments.items || {})[key];
    function adjustEdit(s, a) {
      const r = { ...s };
      // Duur en afstand schalen met elkaar mee, tenzij beide zijn opgegeven
      const dur = a.duur || (a.km && s.km ? Math.round(s.dur * a.km / s.km) : s.dur);
      const km = a.km || (s.km && dur !== s.dur ? (s.sport === 'run' ? halfKm(s.km * dur / s.dur) : Math.round(s.km * dur / s.dur)) : s.km);
      if (dur !== s.dur || km !== s.km) {
        const fix = t => {
          let u = String(t).replaceAll(`${s.dur} min`, `${dur} min`);
          if (s.km) u = u.replace(new RegExp(`(?<![\\d.,×] ?)${String(s.km).replace('.', '[.,]')} km`, 'g'), `${km} km`);
          return u;
        };
        Object.assign(r, { dur, km, blokken: null, title: fix(s.title), summary: fix(s.summary || ''), details: (s.details || []).map(fix) });
      }
      if (a.titel) r.title = a.titel;
      if (a.samenvatting) Object.assign(r, { summary: a.samenvatting, blokken: null });
      if (a.details) Object.assign(r, { details: a.details, blokken: null, stappen: null, tips: null }); // eigen tekst van de coach: oude stappen kloppen niet meer
      if (Array.isArray(a.blokken) && a.blokken.length) r.blokken = a.blokken; // eigen blokken van de coach: Garmin-workout en loopband volgen die
      return r;
    }
    function adjustSession(s, key, logged) {
      const a = adjustFor(key), own = swaps[key];
      if (a && a.vervallen && !logged) return null;
      let sport = own && own.sport;
      if (a && a.sport && (!own || (a.sportSaved || '') > (own.saved || ''))) sport = a.sport;
      const base = s.sport;
      let r = a && a.voor === base ? adjustEdit(s, a) : s;
      if (sport && sport !== r.sport && canSwap(r)) r = swapSport(r);
      if (a && a.voor !== base && a.voor === r.sport) r = adjustEdit(r, a);
      if (a && !a.vervallen && (a.voor === base || a.voor === r.sport || a.naar)) r = { ...r, coached: true, details: a.reden ? [`🧑‍🏫 Aangepast door de coach: ${a.reden}`, ...(r.details || [])] : r.details };
      return r;
    }
    function moveFor(key) {
      const own = moves[key], a = adjustFor(key);
      if (a && a.naar && (!own || (a.naarSaved || '') > (own.saved || ''))) return { to: a.naar };
      return own;
    }

    // Weekschema inclusief coach-aanpassingen, zelf gewisselde sport en verplaatste sessies (binnen dezelfde week)
    function weekPlan(mon) {
      const w = plan(context(mon));
      for (let i = 0; i < 7; i++) {
        const x = (F.extra || {})[ymd(addDays(mon, i))];
        if (x) w[i].unshift(easyRun(x.id, x.title, x.dur));
      }
      for (let i = 0; i < 7; i++) {
        const orig = ymd(addDays(mon, i));
        // Alleen sessies van deze dag zelf; wat al hierheen verplaatst is, is al verwerkt
        w[i] = w[i].map(s => {
          if (s.movedFrom) return s;
          const key = orig + '|' + s.id, mv = moveFor(key);
          const day = mv && !mv.deleted ? mv.to : orig, l = getLog(day + '|' + s.id);
          return adjustSession(s, key, !!(l && l.status !== 'skipped'));
        }).filter(Boolean);
        for (const s of w[i].filter(x => !x.movedFrom)) {
          const mv = moveFor(orig + '|' + s.id);
          if (!mv || mv.deleted || mv.to === orig) continue;
          const to = weekday(mv.to);
          if (+monday(parseYmd(mv.to)) !== +mon) continue;
          w[i] = w[i].filter(x => x !== s);
          w[to].push({ ...s, movedFrom: orig });
        }
      }
      for (let i = 0; i < 7; i++) w[i] = applySick(w[i], ymd(addDays(mon, i)));
      for (let i = 0; i < 7; i++) w[i] = applyBusy(w[i], ymd(addDays(mon, i)));
      return w;
    }

    // Ziek: ziektedag = alleen rustige mobiliteit. Daarna 2 terugkeerdagen zonder intensiteit,
    // en tot 5 dagen na de laatste ziektedag een waarschuwing bij zware sessies. Al gelogde sessies blijven staan.
    const isSick = date => !!(settings.sickDates || {})[date];
    function daysSinceSick(date) {
      if (isSick(date)) return 0;
      for (let n = 1; n <= 5; n++) if (isSick(ymd(addDays(parseYmd(date), -n)))) return n;
      return null;
    }
    const isHard = s => !s.race && (s.id === 'di-iv' && !/herstel/i.test(s.title) || s.id === 'za-lr' && /tempo|×/i.test(s.title) || s.sport === 'bike' && /sweet|FTP|VO2|drempel/i.test(s.title));
    const SICK_RULE = 'Vuistregel: alleen klachten boven de nek (keel, neus)? Dan mag rustig bewegen. Koorts, spierpijn, hoesten op de borst of je algeheel ziek voelen? Dan volledige rust en pas trainen als je 24 u koortsvrij bent.';
    function applySick(day, date) {
      const n = daysSinceSick(date);
      if (n === null) return day;
      const logged = s => { const l = getLog(date + '|' + s.id); return l && l.status !== 'skipped' };
      if (n === 0) {
        const keep = day.filter(logged);
        return [...keep, { id: 'ziek-mob', sport: 'mobility', title: 'Ziek · rustige mobiliteit', dur: 15, summary: 'Geen training. Rustige mobiliteit en eventueel wandelen',
          details: ['Vandaag geen training. Herstel gaat voor: rust, veel drinken, goed slapen.', SICK_RULE,
            'Rustige mobiliteit, alles zonder inspanning: 90/90 heupen 2 × 8, couch stretch 2 × 45 s per kant, kuitstretch 2 × 45 s, thoracale rotatie 2 × 8 per kant, cat-cow 10 ×.',
            F.teksten.ziekActivatie,
            'Voel je je goed genoeg, dan mag je 20–30 min buiten wandelen. Hartslag laag houden.',
            'Nog ziek morgen? Zet die dag ook op 🤒. De terugkeerdagen schuiven dan vanzelf op.'] }];
      }
      return day.map(s => {
        if (logged(s)) return s;
        if (n <= 2 && isHard(s)) {
          if (s.sport === 'run') {
            const dur = s.id === 'za-lr' ? Math.round(s.dur * 0.75) : Math.min(s.dur, 40);
            return easyRun(s.id, (s.id === 'za-lr' ? 'Rustige duurloop' : 'Rustige loop') + ' (na ziekte)', dur,
              { extra: [`Terugkeerdag ${n} na ziekte: ${s.title.toLowerCase()} vervalt. Niet inhalen, het blok loopt gewoon door.`, F.teksten.ziekTerug, SICK_RULE] });
          }
          if (s.sport === 'bike') return { ...s, blokken: null, title: s.title.replace(/sweet spot.*|FTP-test.*|VO2.*|drempel.*/i, '') + 'rustig (na ziekte)', summary: `${s.km} km · Z1–Z2 55–70% FTP${watts(55, 70)}`,
            details: [`Terugkeerdag ${n} na ziekte: geen blokken, alles in Z1–Z2.`, 'Wind tegen of je voelt je slap? Dan liever met de auto of de trein.', SICK_RULE] };
        }
        if (n <= 2 && s.sport === 'strength') return { ...s, title: s.title + ' (licht)', summary: s.summary.replace(/^\d rondes/, '2 rondes').replace(/plyometrie \+ /, ''), stappen: s.stappen && s.stappen.filter(x => !x.plyo).map(x => ({ ...x, sets: Math.min(x.sets, 2) })), details: [`Terugkeerdag ${n} na ziekte: 2 rondes in plaats van 3, geen plyometrie, nergens tot falen. Voel je je slap? Overslaan.`, ...s.details] };
        if (n <= 2 && s.sport === 'run') return { ...s, summary: s.summary.replace(/ \+ 6 × 20 s strides/, ''), details: [`Terugkeerdag ${n} na ziekte: rustig houden, strides overslaan. Hartslag ligt de eerste dagen vaak 5–10 slagen hoger.`, ...s.details] };
        if (isHard(s)) return { ...s, details: [`${n} dagen na ziekte: doe de intensieve delen alleen als je minstens 48 u klachtenvrij bent en de rustige lopen normaal voelden (hartslag niet verhoogd). Twijfel? Dan rustig, zonder tempo.`, ...s.details] };
        return s;
      });
    }
    // Drukke periodes uit het profiel: sommige sessies vervallen, de lange duurloop en de rustige duurloop worden ingekort.
    // Al gelogde sessies blijven staan.
    function applyBusy(day, date) {
      const d = (F.druk || []).find(x => date >= x.van && date < x.tot);
      if (!d) return day;
      const logged = s => { const l = getLog(date + '|' + s.id); return l && l.status !== 'skipped' };
      return day.filter(s => logged(s) || !d.vervalt.includes(s.id)).map(s => {
        if (logged(s) || s.race) return s;
        if (s.id === 'za-lr' && s.sport === 'run' && s.dur > d.maxLang) {
          const r = easyRun('za-lr', 'Rustige duurloop', d.maxLang, { extra: [d.notitie, d.langNotitie] });
          return { ...r, title: `Lange duurloop · ${r.km} km`, optional: false };
        }
        if (s.id === 'wo-ez' && s.sport === 'run' && s.dur > d.maxDuur) return easyRun('wo-ez', s.title, d.maxDuur, { strides: true, extra: [d.notitie] });
        if (d.toon.includes(s.id)) return { ...s, details: [d.notitie, ...(s.details || [])] };
        return s;
      });
    }
    function sessionFor(date, id) {
      return weekPlan(monday(parseYmd(date)))[weekday(date)].find(x => x.id === id);
    }
    // Coachadvies bij het verplaatsen van kracht: zware benen niet vlak voor of na de lange duurloop of een wedstrijd
    function moveAdvice(s, w, to) {
      if (s.sport !== 'strength') return '';
      const has = (i, f) => i >= 0 && i < 7 && w[i].some(f);
      const long = x => x.id === 'za-lr' || x.race;
      // Alleen beensessies botsen met lopen; bovenlijf kan bijna altijd
      if (has(to, x => x.sport === 'strength')) return '⚠ al een krachtsessie op die dag';
      if (!s.legs) return '✓ goede dag';
      if (has(to, long)) return '⚠ zelfde dag als je lange duurloop of wedstrijd';
      const legs = x => x.sport === 'strength' && x.legs;
      if (has(to - 1, legs) || has(to + 1, legs)) return '⚠ te dicht op je andere beensessie';
      if (s.legs === 'light') return '✓ goede dag';
      if (has(to + 1, long)) return '⚠ dag voor je lange duurloop of wedstrijd';
      if (has(to - 1, long)) return '⚠ dag na je lange duurloop of wedstrijd';
      if (has(to + 2, long)) return '⚠ minder dan 48 u voor je lange duurloop';
      if (has(to + 1, x => x.id === 'do-terug' && /sweet/.test(x.title))) return '✓ kan · rij de sweet spot de dag erna op gevoel';
      if (has(to + 1, x => x.id === 'di-iv' && x.title.startsWith('Interval'))) return '⚠ dag voor je intervallen';
      return '✓ goede dag';
    }

    // Weken met sessies: standaard de vorige week + 8 weken vooruit
    function weken(vandaag, van = -1, aantal = 9) {
      const mon = monday(vandaag);
      return Array.from({ length: aantal }, (_, k) => {
        const m = addDays(mon, 7 * (van + k)), c = context(m), w = weekPlan(m);
        return { week: ymd(m), isoWeek: isoWeek(m), phase: c.phase, blockWeek: c.bw, deload: !!c.deload, weeksToMarathon: c.wtr,
          days: w.map((s, i) => ({ date: ymd(addDays(m, i)), day: DAYS[i], sessions: s.map(x => ({ id: x.id, sport: x.sport, title: x.title, summary: x.summary || '', details: x.details || [], plannedMin: x.dur || null, plannedKm: x.km || null, optional: !!x.optional, movedFrom: x.movedFrom || null, blokken: x.blokken || null, stappen: x.stappen || null, tips: x.tips || null })) })) };
      });
    }

    // Elke aanroep van buiten leest eerst de actuele gegevens
    const open = f => (...a) => { ververs(); return f(...a) };
    return { mainRace: open(mainRace), watts: open(watts), context: open(context), weekPlan: open(weekPlan), sessionFor: open(sessionFor), moveAdvice: open(moveAdvice), swapSport: open(swapSport), canSwap: open(canSwap), isHome: open(isHome), isSick: open(isSick), longRun: open(longRun), bikeSpeed: open(bikeSpeed), rideDur: open(rideDur), rideKm: open(rideKm), weken: open(weken) };
  }

  // Nederlandse tijd zonder de tijdzonefunctie: die kost bij het eerste gebruik meer rekentijd dan het hele schema.
  // Zomertijd van de laatste zondag van maart tot de laatste zondag van oktober, telkens 01:00 UTC.
  function nlTijd(moment) {
    const nu = new Date(moment);
    const grens = (maand) => { const d = new Date(Date.UTC(nu.getUTCFullYear(), maand + 1, 0, 1)); d.setUTCDate(d.getUTCDate() - d.getUTCDay()); return d };
    const uren = nu >= grens(2) && nu < grens(9) ? 2 : 1;
    return new Date(nu.getTime() + uren * 36e5).toISOString().slice(0, 16);
  }
  const datumNL = (moment) => nlTijd(moment).slice(0, 10);

  // Schema voor de app, uitgerekend uit de Gist-bestanden. antwoord = { data, profiel, aanpassingen }
  // Gooit een fout als dat niet kan; er is bewust geen terugval op een oud schema.
  function bereken({ data, profiel, aanpassingen }, nu = new Date(), van = -1, aantal = 9) {
    if (!data || !data.settings) throw new Error('Geen instellingen in de trainingsdata');
    const s = maak(() => ({ ...data, aanpassingen, profiel }));
    // Kalenderdatum in Nederland (de Worker draait in UTC)
    const vandaag = parseYmd(datumNL(nu));
    return { v: 1, generated: nu.toISOString(), logicaVerouderd: (data.logicaVersie || '') > VERSIE, weeks: s.weken(vandaag, van, aantal) };
  }

  doel.Schemalogica = { VERSIE, nlTijd, datumNL, bereken, DAYS, monday, addDays, ymd, parseYmd, weeksBetween, weekday, isoWeek, maak };
})(globalThis);
