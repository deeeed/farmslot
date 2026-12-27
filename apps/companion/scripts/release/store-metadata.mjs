#!/usr/bin/env node
// Checks the App Store and Google Play listings in fastlane/ against the stores' limits, then prints
// the fastlane upload of each. Only --execute runs it. No binary is uploaded or submitted for review.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SHOT = /\.png$/;

export const STORES = {
  ios: {
    text: {
      dir: 'fastlane/metadata/en-US',
      limits: {
        name: 30,
        subtitle: 30,
        keywords: 100,
        promotional_text: 170,
        description: 4000,
        release_notes: 4000,
        privacy_url: 255,
        support_url: 255,
      },
    },
    images: [
      { dir: 'fastlane/screenshots/en-US', match: /iphone_69\.png$/, size: [1320, 2868], max: 10 },
      { dir: 'fastlane/screenshots/en-US', match: /ipad_13\.png$/, size: [2064, 2752], max: 10 },
    ],
    // The Deliverfile names the app, the folders and what to skip.
    command: ['deliver', '--overwrite_screenshots', 'true'],
    credential: 'APP_STORE_CONNECT_API_KEY_PATH',
  },
  android: {
    text: {
      dir: 'fastlane/play-metadata/en-US',
      limits: { title: 30, short_description: 80, full_description: 4000 },
    },
    images: [
      { dir: 'fastlane/play-metadata/en-US/images/phoneScreenshots', match: SHOT, min: 2, max: 8 },
      { dir: 'fastlane/play-metadata/en-US/images/tenInchScreenshots', match: SHOT, max: 8 },
      {
        dir: 'fastlane/play-metadata/en-US/images',
        match: /^featureGraphic\.png$/,
        size: [1024, 500],
      },
      { dir: 'fastlane/play-metadata/en-US/images', match: /^icon\.png$/, size: [512, 512] },
    ],
    command: [
      ...['supply', '--package_name', 'net.siteed.farmslot', '--track', 'internal'],
      ...['--metadata_path', './fastlane/play-metadata', '--sync_image_upload', 'true'],
      ...['--skip_upload_apk', 'true', '--skip_upload_aab', 'true'],
      ...['--skip_upload_changelogs', 'true'],
    ],
    credential: 'SUPPLY_JSON_KEY',
  },
};

/** Width, height and whether a PNG has an alpha channel, from its header. */
export function pngHeader(buffer) {
  if (buffer.toString('latin1', 1, 4) !== 'PNG') return undefined;
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
    alpha: [4, 6].includes(buffer[25]),
  };
}

/** Play accepts a side of 320 to 3840 px, with the long side at most twice the short one. */
const fitsPlay = ({ width, height }) => {
  const [short, long] = [width, height].sort((a, b) => a - b);
  return short >= 320 && long <= 3840 && long <= short * 2;
};

export function checkListing(root, { text, images }) {
  const problems = [];
  for (const [name, limit] of Object.entries(text.limits)) {
    const file = `${text.dir}/${name}.txt`;
    const value = existsSync(path.join(root, file))
      ? readFileSync(path.join(root, file), 'utf8').trim()
      : '';
    const length = [...value].length;
    if (!length) problems.push(`${file} is missing or empty`);
    if (length > limit) problems.push(`${file} has ${length} characters, the limit is ${limit}`);
  }
  for (const { dir, match, size, min = 1, max = 1 } of images) {
    const folder = path.join(root, dir);
    const files = existsSync(folder) ? readdirSync(folder).filter((name) => match.test(name)) : [];
    if (files.length < min || files.length > max)
      problems.push(`${dir} has ${files.length} images for ${match}, expected ${min} to ${max}`);
    for (const name of files) {
      const png = pngHeader(readFileSync(path.join(folder, name)));
      if (!png) problems.push(`${dir}/${name} is not a PNG`);
      else if (png.alpha && name !== 'icon.png')
        problems.push(`${dir}/${name} has an alpha channel`);
      else if (size ? png.width !== size[0] || png.height !== size[1] : !fitsPlay(png))
        problems.push(
          `${dir}/${name} is ${png.width}x${png.height}, expected ${size?.join('x') ?? 'a size Google Play accepts'}`,
        );
    }
  }
  return problems;
}

function main(argv) {
  const execute = argv.includes('--execute');
  const platform = argv[argv.indexOf('--platform') + 1];
  const store = STORES[platform];
  if (!argv.includes('--platform') || !store) throw new Error('Pass --platform ios or android');
  const problems = checkListing(app, store);
  if (problems.length)
    throw new Error(`The ${platform} listing is not ready:\n${problems.join('\n')}`);
  console.log(`[release] The ${platform} listing meets the store's limits.`);
  const bin = process.env.FASTLANE_BIN ?? 'fastlane';
  console.log(`[release] ${[bin, ...store.command].join(' ')}`);
  if (!execute) return;
  if (!process.env[store.credential])
    throw new Error(`Set ${store.credential} to the key file before uploading the listing`);
  const { status, error } = spawnSync(bin, store.command, { cwd: app, stdio: 'inherit' });
  if (error) throw new Error(`Cannot run ${bin}: ${error.message}`);
  process.exitCode = status ?? 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`ERROR: ${error.message}`);
    process.exitCode = 1;
  }
}
