import type { TemplateResult } from 'lit';

import type {
  CommandPaletteBuildInput,
  CommandPaletteItem,
} from '../shared/command-palette-model.js';

import type { AppShellHost } from './types.js';

export type CommandPaletteItemsBuilder = (input: CommandPaletteBuildInput) => CommandPaletteItem[];

export interface LoadedPairingModule {
  openPairingPanel(host: AppShellHost): void;
  renderPairingPanel(host: AppShellHost): TemplateResult | '';
}

export interface LoadedVersionDetailsModule {
  renderVersionDetailsModalContent(host: AppShellHost): TemplateResult;
}

export interface LoadedAccountMenuModule {
  renderAccountMenu(host: AppShellHost): TemplateResult;
}

export interface LoadedQuickActionsMenuModule {
  renderQuickActionsMenu(host: AppShellHost): TemplateResult;
}

export interface LoadedCopilotOverlayDrawerModule {
  renderCopilotOverlayDrawer(host: AppShellHost): TemplateResult;
}

let loadedPairing: LoadedPairingModule | null = null;
let loadedVersionDetails: LoadedVersionDetailsModule | null = null;
let loadedCopilotOverlayDrawer: LoadedCopilotOverlayDrawerModule | null = null;
let loadedCommandPaletteBuilder: CommandPaletteItemsBuilder | null = null;
let loadedAccountMenu: LoadedAccountMenuModule | null = null;
let loadedQuickActionsMenu: LoadedQuickActionsMenuModule | null = null;

export function setLoadedCommandPaletteBuilder(builder: CommandPaletteItemsBuilder): void {
  loadedCommandPaletteBuilder = builder;
}

export function getLoadedCommandPaletteBuilder(): CommandPaletteItemsBuilder | null {
  return loadedCommandPaletteBuilder;
}

export function setLoadedPairingModule(mod: LoadedPairingModule): void {
  loadedPairing = mod;
}

export function getLoadedPairingModule(): LoadedPairingModule | null {
  return loadedPairing;
}

export function setLoadedVersionDetailsModule(mod: LoadedVersionDetailsModule): void {
  loadedVersionDetails = mod;
}

export function getLoadedVersionDetailsModule(): LoadedVersionDetailsModule | null {
  return loadedVersionDetails;
}

export function setLoadedCopilotOverlayDrawerModule(mod: LoadedCopilotOverlayDrawerModule): void {
  loadedCopilotOverlayDrawer = mod;
}

export function getLoadedCopilotOverlayDrawerModule(): LoadedCopilotOverlayDrawerModule | null {
  return loadedCopilotOverlayDrawer;
}

export function setLoadedAccountMenuModule(mod: LoadedAccountMenuModule): void {
  loadedAccountMenu = mod;
}

export function getLoadedAccountMenuModule(): LoadedAccountMenuModule | null {
  return loadedAccountMenu;
}

export function setLoadedQuickActionsMenuModule(mod: LoadedQuickActionsMenuModule): void {
  loadedQuickActionsMenu = mod;
}

export function getLoadedQuickActionsMenuModule(): LoadedQuickActionsMenuModule | null {
  return loadedQuickActionsMenu;
}

export function resetLazyModalBridgesForTests(): void {
  loadedPairing = null;
  loadedVersionDetails = null;
  loadedCopilotOverlayDrawer = null;
  loadedCommandPaletteBuilder = null;
  loadedAccountMenu = null;
  loadedQuickActionsMenu = null;
}
