import type { Href } from 'expo-router';

/** Screens a link opens whole, whatever else it says. */
export const PLAIN_SCREENS: ReadonlyMap<string, { route: Href; name: string }> = new Map([
  ['home', { route: '/(tabs)/home', name: 'Home' }],
  ['fleet', { route: '/(tabs)/fleet', name: 'Fleet' }],
  ['dispatch', { route: '/dispatch-queue', name: 'Dispatch queue' }],
  ['dispatch-queue', { route: '/dispatch-queue', name: 'Dispatch queue' }],
  ['work-graphs', { route: '/work-graphs', name: 'Work graphs' }],
]);
