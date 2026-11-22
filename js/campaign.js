(function (global) {
  'use strict';

  // Campaign state, carried from one operation to the next (and across planets). Kept in
  // localStorage (this browser only).
  //   cleared    completed operations: an operation with `requires` (js/data/operations.js)
  //              opens once that one is done, so each planet is played stage by stage
  //   ranks      best overall rank (S/A/B/C, js/results.js) per completed operation, shown as a
  //              medal on the operation select (js/medal.js)
  //   xp         platoon experience → crew level (CREW_LEVELS); every level above 1 adds a
  //              tuning point to the radar charts (js/tuning.js)
  //   wear       wear of the player's tank (0..WEAR_MAX): less armour and top speed until repaired
  //   allies     wingmen the platoon has (lost ones stay lost until replaced)
  //   scrap      scrap banked from the last operation, spent on repairs / replacements and in the field
  //   equipment  fitted equipment ids per planet (js/data/equipment.js); a planet not set up yet
  //              starts with its recommended gear (planet.gear)
  //   support    the people's cooperation on the industrial planet (0..100): every civilian
  //              building the platoon destroys costs SUPPORT_PER_BUILDING
  //   collaborator  whether the collaborator of the escort reached the tunnel (null = not yet)
  //              Both decide how many guerrillas the last stage meets (guerrillaThreat)
  //   sweep      best sweep-operation run per planet id (js/sweep.js): { captured, time, bestLap,
  //              laps }. More compounds wins, then the shorter time. A sweep changes nothing else.
  //   briefingHeard  briefing steps whose line Mio has already given, per operation id
  //              ({ opId: [stepId, ...] }): she talks through each step only the first time
  //   skin       enemy design the player's tank is painted with (kind of js/enemyLooks.js), or null
  //              for its own look. A planet's boss design opens once all the compounds of that
  //              planet's sweep are captured (skinOptions); looks only, nothing else changes
  // Only a completed operation changes it (recordSuccess); a failed sortie is simply retried.
  // URL options: ?unlock opens every stage (and every design), ?reset starts a fresh campaign.

  const STORAGE_KEY = 'planet-panzer.campaign.v1';
  const CREW_LEVELS = [0, 60, 140, 240, 360]; // xp needed for Lv1..Lv5
  const WEAR_MAX = 0.4;
  const MAX_ALLIES = 4;
  const REPAIR_COST_PER_PCT = 6; // scrap per 1% of wear repaired
  const REINFORCE_COST = 70; // scrap per replacement wingman (same as at a field depot)
  const SUPPORT_PER_BUILDING = 4; // cooperation lost per civilian building destroyed

  // XP for a completed operation
  const XP_OPERATION = 20;
  const XP_PER_KILL = 2;
  const XP_NO_LOSSES = 10;

  function fresh() {
    return { cleared: [], ranks: {}, xp: 0, wear: 0, allies: MAX_ALLIES, scrap: 0, equipment: {}, support: 100, collaborator: null, sweep: {}, briefingHeard: {}, skin: null };
  }

  class Campaign {
    constructor() {
      let params = null;
      try {
        params = new URLSearchParams(global.location.search);
      } catch (e) {
        params = null;
      }
      this.unlockAll = !!(params && params.has('unlock'));
      this.state = fresh();
      if (params && params.has('reset')) {
        this._save();
      } else {
        try {
          const raw = global.localStorage.getItem(STORAGE_KEY);
          const data = raw ? JSON.parse(raw) : null;
          if (data && typeof data === 'object') this.state = { ...fresh(), ...data };
        } catch (e) {
          // Storage blocked or unreadable: start a fresh campaign
        }
      }
      this.state.cleared = Array.isArray(this.state.cleared) ? this.state.cleared.map(String) : [];
      if (!this.state.ranks || typeof this.state.ranks !== 'object' || Array.isArray(this.state.ranks)) {
        this.state.ranks = {};
      }
      if (!this.state.equipment || typeof this.state.equipment !== 'object' || Array.isArray(this.state.equipment)) {
        this.state.equipment = {};
      }
      if (!this.state.sweep || typeof this.state.sweep !== 'object' || Array.isArray(this.state.sweep)) {
        this.state.sweep = {};
      }
      if (!this.state.briefingHeard || typeof this.state.briefingHeard !== 'object' || Array.isArray(this.state.briefingHeard)) {
        this.state.briefingHeard = {};
      }
    }

    _save() {
      try {
        global.localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
      } catch (e) {
        // Not saved: progress lasts until the page is closed
      }
    }

    // ---- progress ----
    get cleared() {
      return new Set(this.state.cleared);
    }

    isCleared(opId) {
      return this.state.cleared.includes(opId);
    }

    // Best rank of a completed operation (null if never completed, or completed before ranks were kept)
    bestRank(opId) {
      return this.state.ranks[opId] || null;
    }

    isUnlocked(op) {
      return this.unlockAll || !op.requires || this.state.cleared.includes(op.requires);
    }

    // ---- crew ----
    get xp() {
      return this.state.xp;
    }

    get crewLevel() {
      let lv = 1;
      CREW_LEVELS.forEach((need, i) => {
        if (this.state.xp >= need) lv = i + 1;
      });
      return lv;
    }

    // xp of the next level (null at the top)
    get nextLevelXp() {
      const lv = this.crewLevel;
      return lv < CREW_LEVELS.length ? CREW_LEVELS[lv] : null;
    }

    get tuningBonus() {
      return this.crewLevel - 1;
    }

    // ---- vehicles ----
    get wear() {
      return this.state.wear;
    }

    get allies() {
      return this.state.allies;
    }

    get maxAllies() {
      return MAX_ALLIES;
    }

    get scrap() {
      return this.state.scrap;
    }

    get repairCost() {
      return Math.ceil(this.state.wear * 100 * REPAIR_COST_PER_PCT);
    }

    get reinforceCost() {
      return REINFORCE_COST;
    }

    // Repair all wear for scrap. Returns true if done.
    repair() {
      const cost = this.repairCost;
      if (cost <= 0 || this.state.scrap < cost) return false;
      this.state.scrap -= cost;
      this.state.wear = 0;
      this._save();
      return true;
    }

    // One replacement wingman for scrap. Returns true if done.
    reinforce() {
      if (this.state.allies >= MAX_ALLIES || this.state.scrap < REINFORCE_COST) return false;
      this.state.scrap -= REINFORCE_COST;
      this.state.allies += 1;
      this._save();
      return true;
    }

    // ---- the people (industrial planet) ----
    get support() {
      return this.state.support;
    }

    get collaborator() {
      return this.state.collaborator;
    }

    // Cooperation after `civilLost` more civilian buildings (live figure during a sortie)
    supportAfter(civilLost) {
      return Math.max(0, this.state.support - civilLost * SUPPORT_PER_BUILDING);
    }

    // How hard the last stage's guerrillas hit: 0 (people on our side, collaborator saved) .. 1
    get guerrillaThreat() {
      const lost = (100 - this.state.support) / 100;
      return Math.max(0, Math.min(1, lost * 0.8 + (this.state.collaborator === false ? 0.35 : 0)));
    }

    // ---- equipment ----
    // Ids fitted for the planet; one not set up yet starts with its recommended gear
    equipment(planet) {
      if (!planet) return [];
      const slots = global.GameData.EQUIP_SLOTS;
      const chosen = this.state.equipment[planet.id];
      return (Array.isArray(chosen) ? chosen : planet.gear || []).slice(0, slots);
    }

    setEquipment(planet, ids) {
      this.state.equipment[planet.id] = ids.slice(0, global.GameData.EQUIP_SLOTS);
      this._save();
    }

    // ---- sweep operation (js/sweep.js) ----
    // Best run on the planet (null: never played)
    sweepRecord(planetId) {
      const r = this.state.sweep[planetId];
      if (!r || typeof r !== 'object') return null;
      // A run from when the sweep had more compounds (100) counts as at most a full run now
      const total = global.Sweep.TOTAL;
      return r.captured > total ? { ...r, captured: total } : r;
    }

    // A finished run (completed or the tank lost): { captured, time, laps }. Keeps the better run
    // and the best single lap. Returns { newBest, newBestLap, record }.
    recordSweep(planetId, run) {
      const prev = this.sweepRecord(planetId);
      const newBest = run.captured > 0 && (!prev || run.captured > prev.captured
        || (run.captured === prev.captured && run.time < prev.time));
      const lap = run.laps.length ? Math.min(...run.laps) : null;
      const newBestLap = lap != null && (!prev || prev.bestLap == null || lap < prev.bestLap);
      if (!newBest && !newBestLap) return { newBest: false, newBestLap: false, record: prev };
      const record = {
        captured: newBest ? run.captured : prev.captured,
        time: newBest ? run.time : prev.time,
        laps: newBest ? run.laps.slice() : prev.laps,
        bestLap: newBestLap ? lap : prev ? prev.bestLap : null
      };
      this.state.sweep[planetId] = record;
      this._save();
      return { newBest, newBestLap, record };
    }

    // Whether every compound of the planet's sweep has been captured in one run
    sweepCleared(planetId) {
      const r = this.sweepRecord(planetId);
      return !!r && r.captured >= global.Sweep.TOTAL;
    }

    // ---- design of the player's tank (skin) ----
    // One per planet: the boss of its sweep (js/sweep.js bossOf), open once that sweep is cleared
    skinOptions() {
      return global.GameData.PLANETS.map((planet) => ({
        kind: global.Sweep.bossOf(planet),
        planet,
        unlocked: this.unlockAll || this.sweepCleared(planet.id)
      }));
    }

    isSkinUnlocked(kind) {
      return this.skinOptions().some((o) => o.kind === kind && o.unlocked);
    }

    // Chosen design (null: the tank's own look, or a design that is not open)
    get skin() {
      const kind = this.state.skin;
      return kind && this.isSkinUnlocked(kind) ? kind : null;
    }

    setSkin(kind) {
      this.state.skin = kind && this.isSkinUnlocked(kind) ? kind : null;
      this._save();
    }

    // ---- briefing (js/briefing.js) ----
    // Whether Mio has already given her line for this briefing step of the operation
    heardBriefing(opId, stepId) {
      const steps = this.state.briefingHeard[opId];
      return Array.isArray(steps) && steps.includes(stepId);
    }

    markBriefingHeard(opId, stepId) {
      if (this.heardBriefing(opId, stepId)) return;
      const steps = this.state.briefingHeard[opId];
      this.state.briefingHeard[opId] = Array.isArray(steps) ? [...steps, stepId] : [stepId];
      this._save();
    }

    // ---- end of an operation ----
    // A completed operation: progress, experience, wear and what is left of the platoon carry over.
    // r = { opId, rank, kills, alliesLost, alliesLeft, damageRatio, scrap, civilLost, collaborator }.
    // Returns the changes for the report.
    recordSuccess(r) {
      const s = this.state;
      const before = { level: this.crewLevel, wear: s.wear, xp: s.xp, support: s.support };
      s.support = this.supportAfter(r.civilLost || 0);
      if (r.collaborator != null) s.collaborator = r.collaborator;
      const xpGain = XP_OPERATION + r.kills * XP_PER_KILL + (r.alliesLost === 0 ? XP_NO_LOSSES : 0);
      s.xp += xpGain;
      s.wear = Math.min(WEAR_MAX, s.wear + Math.min(0.15, 0.03 + r.damageRatio * 0.08));
      s.allies = Math.max(0, Math.min(MAX_ALLIES, r.alliesLeft));
      s.scrap = Math.max(0, Math.round(r.scrap));
      if (!s.cleared.includes(r.opId)) s.cleared.push(r.opId);
      if (r.rank && global.Medal.isBetter(r.rank, s.ranks[r.opId])) s.ranks[r.opId] = r.rank;
      this._save();
      return {
        xpGain,
        xp: s.xp,
        levelBefore: before.level,
        level: this.crewLevel,
        nextLevelXp: this.nextLevelXp,
        wearBefore: before.wear,
        wear: s.wear,
        allies: s.allies,
        scrap: s.scrap,
        civilLost: r.civilLost || 0,
        supportBefore: before.support,
        support: s.support,
        collaborator: r.collaborator,
        campaignDone: r.last === true
      };
    }
  }

  global.Campaign = new Campaign();
})(window);
