import { Tick, UnitType } from "@openfront/engine-api/game/GameTypes";
import { NukeMagnitude } from "@openfront/engine-lib/configuration/Config";
import {
  AttackLogicInput,
  AttackLogicResult,
  EngineConfig,
} from "@openfront/engine/configuration/EngineConfig";

export class TestConfig extends EngineConfig {
  private _proximityBonusPortsNb: number = 0;
  private _defaultNukeSpeed: number = 4;
  private _spawnImmunityDuration: number = 0;
  private _nationSpawnImmunityDuration: number = 0;
  // Strong diplomacy is on in real games; tests opt in explicitly so the
  // classic-rule tests keep asserting immediate attacks.
  private _strongDiplomacy: boolean = false;
  private _general: boolean = false;
  private _warWarningTicks: number | null = null;
  private _birthShieldTicks: number | null = null;
  private _betrayalExposureTicks: number | null = null;
  private _peaceProposalTicks: number | null = null;
  private _treatyDurationTicks: number | null = null;
  private _treatyProposalTicks: number | null = null;
  private _ultimatumTicks: number | null = null;
  private _ultimatumCooldownTicks: number | null = null;
  private _ultimatumJustCauseTicks: number | null = null;
  private _ultimatumReducedWarningTicks: number | null = null;
  private _embargoToggleCooldownTicks: number | null = null;
  private _torpedoRange: number | null = null;

  disableNavMesh(): boolean {
    return this.gameConfig().disableNavMesh ?? true;
  }

  proximityBonusPortsNb(totalPorts: number): number {
    return this._proximityBonusPortsNb;
  }

  // Specific to TestConfig
  setProximityBonusPortsNb(nb: number): void {
    this._proximityBonusPortsNb = nb;
  }

  nukeMagnitudes(_: UnitType): NukeMagnitude {
    return { inner: 1, outer: 1 };
  }

  setDefaultNukeSpeed(speed: number): void {
    this._defaultNukeSpeed = speed;
  }

  // Flat speed for all nuke types so test tick counts stay predictable.
  nukeSpeed(_: UnitType): number {
    return this._defaultNukeSpeed;
  }

  defaultNukeTargetableRange(): number {
    return 20;
  }

  deletionMarkDuration(): number {
    return 5;
  }

  defaultSamRange(): number {
    return 20;
  }

  samRange(level: number): number {
    return 20;
  }

  setSpawnImmunityDuration(duration: Tick) {
    this._spawnImmunityDuration = duration;
  }

  spawnImmunityDuration(): Tick {
    return this._spawnImmunityDuration;
  }

  setNationSpawnImmunityDuration(duration: Tick) {
    this._nationSpawnImmunityDuration = duration;
  }

  nationSpawnImmunityDuration(): Tick {
    return this._nationSpawnImmunityDuration;
  }

  setStrongDiplomacy(on: boolean): void {
    this._strongDiplomacy = on;
  }
  strongDiplomacy(): boolean {
    return this._strongDiplomacy;
  }
  setGeneral(on: boolean): void {
    this._general = on;
  }
  generalEnabled(): boolean {
    return this._general;
  }
  setWarDeclarationWarningTicks(ticks: number): void {
    this._warWarningTicks = ticks;
  }
  warDeclarationWarningTicks(): Tick {
    return this._warWarningTicks ?? super.warDeclarationWarningTicks();
  }
  setBetrayalExposureTicks(ticks: number): void {
    this._betrayalExposureTicks = ticks;
  }
  betrayalExposureTicks(): Tick {
    return this._betrayalExposureTicks ?? super.betrayalExposureTicks();
  }
  setBirthShieldTicks(ticks: number): void {
    this._birthShieldTicks = ticks;
  }
  birthShieldTicks(): Tick {
    return this._birthShieldTicks ?? super.birthShieldTicks();
  }
  setPeaceProposalDurationTicks(ticks: number): void {
    this._peaceProposalTicks = ticks;
  }
  peaceProposalDurationTicks(): Tick {
    return this._peaceProposalTicks ?? super.peaceProposalDurationTicks();
  }
  setNonAggressionTreatyDurationTicks(ticks: number): void {
    this._treatyDurationTicks = ticks;
  }
  nonAggressionTreatyDurationTicks(): Tick {
    return (
      this._treatyDurationTicks ?? super.nonAggressionTreatyDurationTicks()
    );
  }
  setTreatyProposalDurationTicks(ticks: number): void {
    this._treatyProposalTicks = ticks;
  }
  treatyProposalDurationTicks(): Tick {
    return this._treatyProposalTicks ?? super.treatyProposalDurationTicks();
  }

  setUltimatumDurationTicks(ticks: number): void {
    this._ultimatumTicks = ticks;
  }
  ultimatumDurationTicks(): Tick {
    return this._ultimatumTicks ?? super.ultimatumDurationTicks();
  }
  setUltimatumCooldownTicks(ticks: number): void {
    this._ultimatumCooldownTicks = ticks;
  }
  ultimatumCooldownTicks(): Tick {
    return this._ultimatumCooldownTicks ?? super.ultimatumCooldownTicks();
  }
  setUltimatumJustCauseTicks(ticks: number): void {
    this._ultimatumJustCauseTicks = ticks;
  }
  ultimatumJustCauseTicks(): Tick {
    return this._ultimatumJustCauseTicks ?? super.ultimatumJustCauseTicks();
  }
  setUltimatumReducedWarningTicks(ticks: number): void {
    this._ultimatumReducedWarningTicks = ticks;
  }
  ultimatumReducedWarningTicks(): Tick {
    return (
      this._ultimatumReducedWarningTicks ?? super.ultimatumReducedWarningTicks()
    );
  }
  setEmbargoToggleCooldownTicks(ticks: number): void {
    this._embargoToggleCooldownTicks = ticks;
  }
  embargoToggleCooldownTicks(): Tick {
    return (
      this._embargoToggleCooldownTicks ?? super.embargoToggleCooldownTicks()
    );
  }

  /** Shrink torpedo range so pursuit fits the 16x16 test maps. */
  setTorpedoRange(range: number): void {
    this._torpedoRange = range;
  }
  submarineTorpedoRange(): number {
    return this._torpedoRange ?? super.submarineTorpedoRange();
  }
  destroyerTorpedoRange(): number {
    return this._torpedoRange ?? super.destroyerTorpedoRange();
  }
  destroyerBlockadeRadius(): number {
    return this._torpedoRange ?? super.destroyerBlockadeRadius();
  }

  attackLogic(_input: AttackLogicInput): AttackLogicResult {
    return { attackerTroopLoss: 1, defenderTroopLoss: 1, tickFraction: 1 };
  }
}
export class UseRealAttackLogic extends TestConfig {
  attackLogic(input: AttackLogicInput): AttackLogicResult {
    return EngineConfig.prototype.attackLogic.call(this, input);
  }
}
