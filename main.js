const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const AdmZip = require('adm-zip');
const { execFile } = require('child_process');
const { Client, Authenticator } = require('minecraft-launcher-core');
const { Auth } = require('msmc');
const { autoUpdater } = require('electron-updater');

let mainWindow;
let currentAuth = null;
const cachedJavaByMajor = new Map();
let activeInstanceId = null;
let minecraftVersionsCache = null;
let activeGameProcess = null;
let updateState = {
  status: 'checking',
  message: 'Güncellemeler kontrol ediliyor...',
  percent: 0
};

const MODRINTH_HEADERS = {
  'User-Agent': `AetherLauncher/${app.getVersion()} (custom-electron-client)`
};
const CUSTOM_SKIN_LOADER_PROJECT = 'customskinloader';

function getLauncherSettingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function validateLauncherSettings(settings) {
  if (
    !settings ||
    typeof settings !== 'object' ||
    Array.isArray(settings) ||
    typeof settings.version !== 'string' ||
    settings.version.length > 32 ||
    typeof settings.ram !== 'string' ||
    settings.ram.length > 3 ||
    typeof settings.offlineMode !== 'boolean' ||
    typeof settings.offlineUsername !== 'string' ||
    settings.offlineUsername.length > 32 ||
    !['vanilla', 'fabric', 'forge'].includes(settings.loader)
  ) {
    throw new Error('Launcher ayarları geçersiz.');
  }

  return {
    version: settings.version,
    ram: settings.ram,
    offlineMode: settings.offlineMode,
    offlineUsername: settings.offlineUsername,
    loader: settings.loader,
    theme: ['emerald', 'blue', 'purple', 'red'].includes(settings.theme) ? settings.theme : 'emerald'
  };
}

function loadLauncherSettings() {
  const settingsPath = getLauncherSettingsPath();
  if (!fs.existsSync(settingsPath)) return null;
  return validateLauncherSettings(JSON.parse(fs.readFileSync(settingsPath, 'utf8')));
}

function saveLauncherSettings(settings) {
  const settingsPath = getLauncherSettingsPath();
  const normalizedSettings = validateLauncherSettings(settings);
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });

  const temporaryPath = `${settingsPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryPath, JSON.stringify(normalizedSettings, null, 2), 'utf8');
  fs.renameSync(temporaryPath, settingsPath);
}

function getInstancesRoot() {
  return path.join(app.getPath('appData'), '.my-custom-mc');
}

function getInstanceRegistry() {
  const root = getInstancesRoot();
  fs.mkdirSync(root, { recursive: true });
  const registryPath = path.join(root, 'instances.json');
  if (!fs.existsSync(registryPath)) {
    fs.writeFileSync(registryPath, JSON.stringify({
      activeInstanceId: 'default',
      instances: [{ id: 'default', name: 'Mevcut Instance' }]
    }, null, 2), 'utf8');
  }

  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  if (
    !registry ||
    !Array.isArray(registry.instances) ||
    !registry.instances.some((instance) => instance.id === 'default') ||
    !registry.instances.every((instance) =>
      instance &&
      typeof instance.id === 'string' &&
      typeof instance.name === 'string' &&
      (instance.id === 'default' || /^[a-f0-9-]{36}$/i.test(instance.id))
    )
  ) {
    throw new Error('Minecraft instance kayıt dosyası geçersiz.');
  }
  if (!registry.instances.some((instance) => instance.id === registry.activeInstanceId)) {
    registry.activeInstanceId = 'default';
    fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2), 'utf8');
  }
  return registry;
}

function saveInstanceRegistry(registry) {
  fs.writeFileSync(
    path.join(getInstancesRoot(), 'instances.json'),
    JSON.stringify(registry, null, 2),
    'utf8'
  );
}

function getGameRoot(instanceId) {
  const registry = getInstanceRegistry();
  const selectedId = instanceId || activeInstanceId || registry.activeInstanceId;
  const instance = registry.instances.find((item) => item.id === selectedId);
  if (!instance) {
    throw new Error('Seçili Minecraft instance bulunamadı.');
  }
  activeInstanceId = selectedId;

  const root = selectedId === 'default'
    ? getInstancesRoot()
    : path.join(getInstancesRoot(), 'instances', selectedId);
  fs.mkdirSync(path.join(root, 'mods'), { recursive: true });
  fs.mkdirSync(path.join(root, 'resourcepacks'), { recursive: true });
  return root;
}

function createInstance(name) {
  const normalizedName = typeof name === 'string' ? name.trim() : '';
  if (!normalizedName || normalizedName.length > 32) {
    return { success: false, error: 'Instance adı 1-32 karakter arasında olmalı.' };
  }

  const registry = getInstanceRegistry();
  if (registry.instances.some((instance) => instance.name.toLocaleLowerCase() === normalizedName.toLocaleLowerCase())) {
    return { success: false, error: 'Bu isimde bir instance zaten var.' };
  }

  const instance = { id: crypto.randomUUID(), name: normalizedName };
  registry.instances.push(instance);
  registry.activeInstanceId = instance.id;
  saveInstanceRegistry(registry);
  getGameRoot(instance.id);
  return { success: true, instance, activeInstanceId: instance.id };
}

function getModrinthInstallState() {
  const statePath = path.join(getGameRoot(), 'modrinth-installed.json');
  if (!fs.existsSync(statePath)) return {};

  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error('Modrinth kurulum kayıt dosyası geçersiz.');
  }
  return state;
}

function getInstalledModrinthKeys() {
  const modsDir = path.join(getGameRoot(), 'mods');
  return Object.entries(getModrinthInstallState())
    .filter(([, filename]) => {
      if (typeof filename !== 'string' || path.basename(filename) !== filename) return false;
      return fs.existsSync(path.join(modsDir, filename)) ||
        fs.existsSync(path.join(modsDir, `${filename}.disabled`));
    })
    .map(([key]) => key);
}

function getResourcePackInstallState() {
  const statePath = path.join(getGameRoot(), 'modrinth-resourcepacks-installed.json');
  if (!fs.existsSync(statePath)) return {};

  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error('Modrinth kaynak paketi kurulum kayıt dosyası geçersiz.');
  }
  return state;
}

function getInstalledResourcePackKeys() {
  const resourcePacksDir = path.join(getGameRoot(), 'resourcepacks');
  return Object.entries(getResourcePackInstallState())
    .filter(([, filename]) => {
      if (typeof filename !== 'string' || path.basename(filename) !== filename) return false;
      return fs.existsSync(path.join(resourcePacksDir, filename));
    })
    .map(([key]) => key);
}

function validatePlayerName(playerName) {
  const name = typeof playerName === 'string' ? playerName.trim() : '';
  if (!/^[A-Za-z0-9_]{1,16}$/.test(name)) {
    throw new Error('Minecraft oyuncu adı 1-16 karakter olmalı ve yalnızca harf, sayı veya _ içermeli.');
  }
  return name;
}

function getCustomizationTexturePath(gameRoot, type, playerName) {
  if (type !== 'skin' && type !== 'cape') {
    throw new Error('Özelleştirme türü geçersiz.');
  }
  const folder = type === 'skin' ? 'skins' : 'capes';
  return path.join(gameRoot, 'CustomSkinLoader', 'LocalSkin', folder, `${playerName}.png`);
}

function validateCustomizationTextureBuffer(buffer, type) {
  if (type !== 'skin' && type !== 'cape') {
    throw new Error('Özelleştirme türü geçersiz.');
  }
  if (!Buffer.isBuffer(buffer) || buffer.length < 24 || buffer.length > 2 * 1024 * 1024) {
    throw new Error('PNG dosyası boş veya 2 MB sınırını aşıyor.');
  }
  if (!buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    throw new Error('Dosya geçerli bir PNG görseli değil.');
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  const validDimensions = type === 'skin'
    ? width >= 64 && width <= 1024 && width % 64 === 0 && (height === width || height * 2 === width)
    : width >= 64 && width <= 1024 && width % 64 === 0 && height * 2 === width;
  if (!validDimensions) {
    throw new Error(type === 'skin'
      ? 'Skin boyutu 64x64 veya eski tip 64x32 (veya bunların ölçekli katları) olmalı.'
      : 'Cape boyutu 64x32 oranında (veya ölçekli katları) olmalı.');
  }
  return buffer;
}

function validateCustomizationTexture(filePath, type) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || path.extname(filePath).toLowerCase() !== '.png') {
    throw new Error('Lütfen geçerli bir PNG dosyası seç.');
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    throw new Error('Seçilen PNG dosyası okunamıyor.');
  }
  if (stat.size < 24 || stat.size > 2 * 1024 * 1024) {
    throw new Error('PNG dosyası boş veya 2 MB sınırını aşıyor.');
  }
  return validateCustomizationTextureBuffer(fs.readFileSync(filePath), type);
}

function removeOtherCustomSkinLoaderVersions(modsDir, keepFilename) {
  for (const existingFile of fs.readdirSync(modsDir)) {
    if (
      existingFile !== keepFilename &&
      /^CustomSkinLoader.*\.jar(?:\.disabled)?$/i.test(existingFile)
    ) {
      fs.unlinkSync(path.join(modsDir, existingFile));
    }
  }
}

async function installCustomSkinLoader(gameRoot, version, loader, log) {
  if (!['fabric', 'forge'].includes(loader)) {
    throw new Error('Özel skin ve cape için Oyna menüsünden Fabric veya Forge seç.');
  }
  const gameVersion = typeof version === 'string' ? version.trim() : '';
  if (!gameVersion || gameVersion.length > 32) {
    throw new Error('Geçerli bir Minecraft sürümü gir.');
  }

  const params = new URLSearchParams({
    loaders: JSON.stringify([loader]),
    game_versions: JSON.stringify([gameVersion])
  });
  const versionsResponse = await fetch(
    `https://api.modrinth.com/v2/project/${CUSTOM_SKIN_LOADER_PROJECT}/version?${params.toString()}`,
    { headers: MODRINTH_HEADERS }
  );
  if (!versionsResponse.ok) {
    throw new Error(`CustomSkinLoader sürümü alınamadı: HTTP ${versionsResponse.status}`);
  }
  const versions = await versionsResponse.json();
  const compatibleVersion = Array.isArray(versions)
    ? versions.find((item) =>
      item.loaders?.includes(loader) && item.game_versions?.includes(gameVersion)
    )
    : null;
  if (!compatibleVersion) {
    throw new Error(`CustomSkinLoader için ${gameVersion} / ${loader} uyumlu sürüm bulunamadı.`);
  }

  const file = compatibleVersion.files?.find((item) => item.primary) || compatibleVersion.files?.[0];
  if (!file || !file.url || !file.filename || path.basename(file.filename) !== file.filename || /[\\/]/.test(file.filename)) {
    throw new Error('CustomSkinLoader indirme bilgisi geçersiz.');
  }
  const downloadUrl = new URL(file.url);
  if (downloadUrl.protocol !== 'https:' || downloadUrl.hostname !== 'cdn.modrinth.com') {
    throw new Error('CustomSkinLoader indirme adresi güvenli değil.');
  }

  const modsDir = path.join(gameRoot, 'mods');
  fs.mkdirSync(modsDir, { recursive: true });
  const modPath = path.join(modsDir, file.filename);
  const expectedSha1 = file.hashes?.sha1;
  if (expectedSha1 && fs.existsSync(modPath)) {
    const existingHash = crypto.createHash('sha1').update(fs.readFileSync(modPath)).digest('hex');
    if (existingHash === expectedSha1) {
      removeOtherCustomSkinLoaderVersions(modsDir, file.filename);
      log(`[CUSTOMIZATION] CustomSkinLoader zaten kurulu: ${file.filename}`);
      return;
    }
  }

  const fileResponse = await fetch(downloadUrl, { headers: MODRINTH_HEADERS });
  if (!fileResponse.ok) {
    throw new Error(`CustomSkinLoader indirilemedi: HTTP ${fileResponse.status}`);
  }
  const modBuffer = Buffer.from(await fileResponse.arrayBuffer());
  if (modBuffer.length === 0 || modBuffer.length > 20 * 1024 * 1024) {
    throw new Error('CustomSkinLoader dosya boyutu geçersiz.');
  }
  if (expectedSha1 && crypto.createHash('sha1').update(modBuffer).digest('hex') !== expectedSha1) {
    throw new Error('CustomSkinLoader dosyasının SHA-1 doğrulaması başarısız.');
  }
  fs.writeFileSync(modPath, modBuffer);
  removeOtherCustomSkinLoaderVersions(modsDir, file.filename);
  log(`[CUSTOMIZATION] CustomSkinLoader kuruldu: ${file.filename}`);
}

function getCustomizationTextures(gameRoot, playerName) {
  const name = validatePlayerName(playerName);
  const textureData = {};
  for (const type of ['skin', 'cape']) {
    const texturePath = getCustomizationTexturePath(gameRoot, type, name);
    textureData[type] = fs.existsSync(texturePath)
      ? `data:image/png;base64,${fs.readFileSync(texturePath).toString('base64')}`
      : null;
  }
  return textureData;
}

function findJava(major) {
  if (cachedJavaByMajor.has(major)) return cachedJavaByMajor.get(major);
  const candidates = [];

  if (process.platform === 'win32') {
    const searchRoots = [
      'C:\\Program Files\\Java',
      'C:\\Program Files\\Eclipse Adoptium',
      'C:\\Program Files\\Microsoft',
      'C:\\Program Files\\Zulu',
      'C:\\Program Files\\BellSoft\\LibericaJDK',
      'C:\\Program Files (x86)\\Java'
    ];

    for (const rootDir of searchRoots) {
      if (!fs.existsSync(rootDir)) continue;
      try {
        const entries = fs.readdirSync(rootDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          if (new RegExp(`(?:^|[^0-9])${major}(?:[^0-9]|$)`).test(entry.name)) {
            const javawPath = path.join(rootDir, entry.name, 'bin', 'javaw.exe');
            const javaPath = path.join(rootDir, entry.name, 'bin', 'java.exe');
            if (fs.existsSync(javawPath)) candidates.push(javawPath);
            else if (fs.existsSync(javaPath)) candidates.push(javaPath);
          }
        }
      } catch (_) {}
    }
  } else {
    const unixRoots = ['/usr/lib/jvm', '/Library/Java/JavaVirtualMachines'];
    for (const rootDir of unixRoots) {
      if (!fs.existsSync(rootDir)) continue;
      try {
        const entries = fs.readdirSync(rootDir, { withFileTypes: true });
        for (const entry of entries) {
          if (new RegExp(`(?:^|[^0-9])${major}(?:[^0-9]|$)`).test(entry.name)) {
            const binPath = path.join(rootDir, entry.name, 'bin', 'java');
            if (fs.existsSync(binPath)) candidates.push(binPath);
          }
        }
      } catch (_) {}
    }
  }

  const result = candidates.length > 0 ? candidates[0] : null;
  cachedJavaByMajor.set(major, result);
  return result;
}

function getJavaExecutable(detectedJava) {
  if (detectedJava) {
    if (detectedJava.endsWith('javaw.exe')) {
      const exeCandidate = detectedJava.replace(/javaw\.exe$/i, 'java.exe');
      if (fs.existsSync(exeCandidate)) return exeCandidate;
    }
    return detectedJava;
  }
  return process.platform === 'win32' ? 'java.exe' : 'java';
}

function requiredJavaMajor(mcVersion) {
  const parts = String(mcVersion).split('.').map(Number);
  if (parts[0] >= 26) return 25;
  if (parts[0] === 25) return 21;
  if (parts[0] > 1) return 21;
  const [major = 1, minor = 0, patch = 0] = parts;
  if (major > 1 || (major === 1 && minor > 20) || (major === 1 && minor === 20 && patch >= 5)) return 21;
  if (major === 1 && minor >= 18) return 17;
  if (major === 1 && minor === 17) return 16;
  return 8;
}

async function ensureJavaRuntime(major, log) {
  const systemJava = findJava(major);
  if (systemJava) return systemJava;

  const runtimeRoot = path.join(app.getPath('userData'), 'runtimes', `java-${major}`);
  const javaExe = process.platform === 'win32' ? 'javaw.exe' : 'java';
  const existing = path.join(runtimeRoot, 'bin', javaExe);
  if (fs.existsSync(existing)) {
    cachedJavaByMajor.set(major, existing);
    return existing;
  }
  if (process.platform !== 'win32') throw new Error(`Java ${major} bulunamadı. Bu launcher Java'yı otomatik kurmayı Windows'ta destekliyor.`);

  log(`[JAVA] Java ${major} bulunamadı; uyumlu Java çalışma ortamı indiriliyor...`);
  const apiUrl = `https://api.adoptium.net/v3/binary/latest/${major}/ga/windows/x64/jre/hotspot/normal/eclipse?project=jdk`;
  const response = await fetch(apiUrl, { headers: MODRINTH_HEADERS, redirect: 'follow' });
  if (!response.ok) throw new Error(`Java ${major} indirilemedi: HTTP ${response.status}`);
  const archiveBuffer = Buffer.from(await response.arrayBuffer());
  if (archiveBuffer.length > 512 * 1024 * 1024) throw new Error('Java kurulum dosyası beklenenden büyük.');

  const stagingRoot = `${runtimeRoot}.installing-${process.pid}`;
  fs.rmSync(stagingRoot, { recursive: true, force: true });
  fs.mkdirSync(stagingRoot, { recursive: true });
  try {
    new AdmZip(archiveBuffer).extractAllTo(stagingRoot, true);
    const extractedDir = fs.readdirSync(stagingRoot, { withFileTypes: true }).find((entry) => entry.isDirectory());
    if (!extractedDir) throw new Error('Java arşivinde çalışma ortamı bulunamadı.');
    const extractedJava = path.join(stagingRoot, extractedDir.name, 'bin', javaExe);
    if (!fs.existsSync(extractedJava)) throw new Error(`İndirilen Java ${major} arşivinde ${javaExe} yok.`);
    fs.rmSync(runtimeRoot, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(runtimeRoot), { recursive: true });
    fs.renameSync(path.join(stagingRoot, extractedDir.name), runtimeRoot);
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }

  const installedJava = path.join(runtimeRoot, 'bin', javaExe);
  cachedJavaByMajor.set(major, installedJava);
  log(`[JAVA] Java ${major} hazır: ${installedJava}`);
  return installedJava;
}

async function installFabric(mcVersion, gameRoot, log, requestedLoaderVersion = '', offline = false) {
  const versionsDir = path.join(gameRoot, 'versions');
  const findCachedProfile = () => {
    if (!fs.existsSync(versionsDir)) return null;
    const expectedId = requestedLoaderVersion
      ? `fabric-loader-${requestedLoaderVersion}-${mcVersion}`
      : '';
    if (expectedId && fs.existsSync(path.join(versionsDir, expectedId, `${expectedId}.json`))) return expectedId;
    return requestedLoaderVersion ? null : fs.readdirSync(versionsDir).find((name) =>
      name.startsWith('fabric-loader-') && name.endsWith(`-${mcVersion}`) &&
      fs.existsSync(path.join(versionsDir, name, `${name}.json`))
    ) || null;
  };

  try {
    const loadersRes = await fetch(`https://meta.fabricmc.net/v2/versions/loader/${encodeURIComponent(mcVersion)}`);
    if (!loadersRes.ok) throw new Error(`Fabric loader listesi alınamadı (${mcVersion}): HTTP ${loadersRes.status}`);
    const loaders = await loadersRes.json();
    if (!Array.isArray(loaders) || loaders.length === 0) throw new Error(`${mcVersion} sürümü için Fabric loader bulunamadı.`);

    const chosenEntry = requestedLoaderVersion
      ? loaders.find((item) => item.loader?.version === requestedLoaderVersion)
      : (loaders.find((item) => item.loader?.stable) || loaders[0]);
    if (!chosenEntry) throw new Error(`Fabric loader ${requestedLoaderVersion} bulunamadı.`);
    const chosenLoader = chosenEntry.loader.version;
    const profileUrl = `https://meta.fabricmc.net/v2/versions/loader/${encodeURIComponent(mcVersion)}/${encodeURIComponent(chosenLoader)}/profile/json`;
    log(`[FABRIC] Loader ${chosenLoader} profili indiriliyor...`);
    const profileRes = await fetch(profileUrl);
    if (!profileRes.ok) throw new Error(`Fabric profil JSON indirilemedi: HTTP ${profileRes.status}`);

    const profileJson = await profileRes.json();
    const profileId = profileJson.id || `fabric-loader-${chosenLoader}-${mcVersion}`;
    const versionDir = path.join(versionsDir, profileId);
    fs.mkdirSync(versionDir, { recursive: true });
    fs.writeFileSync(path.join(versionDir, `${profileId}.json`), JSON.stringify(profileJson, null, 2), 'utf8');
    log(`[FABRIC] Profil hazır: ${profileId}`);
    return profileId;
  } catch (err) {
    const cachedId = findCachedProfile();
    if (cachedId) {
      log(`[FABRIC] İnternet üzerinden profil alınamadı; önbellekteki profil kullanılıyor: ${cachedId}`);
      return cachedId;
    }
    const suffix = offline ? ' İnternet bağlantısını kontrol et.' : '';
    throw new Error(`${err.message}${suffix}`);
  }
}

function installForgeFromJar(installerJarPath, gameRoot, javaBin, log) {
  return new Promise((resolve, reject) => {
    if (!installerJarPath || !fs.existsSync(installerJarPath)) {
      reject(new Error('Geçerli bir Forge installer (.jar) dosyası seçilmedi.'));
      return;
    }

    const versionsDir = path.join(gameRoot, 'versions');
    fs.mkdirSync(versionsDir, { recursive: true });

    const beforeSet = new Set(fs.readdirSync(versionsDir));
    log(`[FORGE] Installer çalıştırılıyor: ${path.basename(installerJarPath)}`);

    execFile(javaBin, ['-jar', installerJarPath, '--installClient', gameRoot], (err, stdout, stderr) => {
      if (stdout && stdout.trim()) log(`[FORGE] ${stdout.trim()}`);
      if (stderr && stderr.trim()) log(`[FORGE-ERR] ${stderr.trim()}`);

      const afterDirs = fs.readdirSync(versionsDir).filter((name) => {
        const full = path.join(versionsDir, name);
        return fs.statSync(full).isDirectory();
      });

      const newlyCreated = afterDirs.filter((name) => !beforeSet.has(name) && name.toLowerCase().includes('forge'));
      const anyForge = afterDirs.filter((name) => name.toLowerCase().includes('forge'));

      if (newlyCreated.length > 0) {
        log(`[FORGE] Profil kuruldu: ${newlyCreated[0]}`);
        resolve(newlyCreated[0]);
        return;
      }

      if (anyForge.length > 0) {
        log(`[FORGE] Mevcut profil kullanılıyor: ${anyForge[anyForge.length - 1]}`);
        resolve(anyForge[anyForge.length - 1]);
        return;
      }

      if (err) {
        reject(new Error(`Forge kurulumu başarısız: ${err.message}`));
        return;
      }

      reject(new Error('Forge profili oluşturulamadı. Installer sürümünü kontrol et.'));
    });
  });
}

function findCachedForgeProfile(gameRoot, mcVersion) {
  const versionsDir = path.join(gameRoot, 'versions');
  if (!fs.existsSync(versionsDir)) return null;
  for (const name of fs.readdirSync(versionsDir)) {
    if (!name.toLowerCase().includes('forge')) continue;
    const profilePath = path.join(versionsDir, name, `${name}.json`);
    if (!fs.existsSync(profilePath)) continue;
    try {
      const profile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
      if (profile.inheritsFrom === mcVersion || name.startsWith(`${mcVersion}-`)) return name;
    } catch {}
  }
  return null;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    icon: path.join(__dirname, 'assets', 'aether-icon.ico'),
    width: 1040,
    height: 680,
    minWidth: 960,
    minHeight: 620,
    frame: false,
    backgroundColor: '#0d1015',
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    }
  });

  mainWindow.loadFile('index.html');
}

function publishUpdateState(status, message = '', percent = 0, version = null) {
  updateState = { status, message, percent, version };
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update-status', updateState);
  }
}

function startUpdateCheck() {
  if (!app.isPackaged) {
    publishUpdateState('ready');
    return;
  }

  autoUpdater.allowPrerelease = false;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('checking-for-update', () => {
    publishUpdateState('checking', 'Aether Launcher güncellemeleri kontrol ediliyor...');
  });
  autoUpdater.on('update-available', (info) => {
    publishUpdateState('available', `${info.version} sürümü bulundu. Güncellemek ister misin?`, 0, info.version);
  });
  autoUpdater.on('update-not-available', () => {
    publishUpdateState('ready');
  });
  autoUpdater.on('download-progress', (progress) => {
    const percent = Math.max(0, Math.min(100, Math.round(progress.percent)));
    publishUpdateState('downloading', `Güncelleme indiriliyor: %${percent}`, percent, updateState.version);
  });
  autoUpdater.on('update-downloaded', (info) => {
    publishUpdateState('installing', `${info.version} indirildi. Launcher yeniden başlatılıyor...`, 100, info.version);
    setTimeout(() => {
      try {
        autoUpdater.quitAndInstall(false, true);
      } catch (err) {
        publishUpdateState('error', `Güncelleme kurulamadı: ${err.message}`);
      }
    }, 1000);
  });
  autoUpdater.on('error', (err) => {
    if (updateState.status !== 'downloading' && updateState.status !== 'installing') {
      console.warn('Güncelleme kontrolü atlandı; launcher çevrimdışı kullanılabilir:', err.message);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('log', `[UPDATE] Güncelleme sunucusuna ulaşılamadı; launcher kullanıma devam ediyor. ${err.message}`);
      }
      publishUpdateState('ready');
    } else {
      publishUpdateState('error', `Güncelleme kontrol edilemedi: ${err.message}`);
    }
  });

  autoUpdater.checkForUpdates().catch((err) => {
    console.warn('Güncelleme kontrolü atlandı; launcher çevrimdışı kullanılabilir:', err.message);
    publishUpdateState('ready');
  });
}

process.on('uncaughtException', (err) => {
  console.error('UNCAUGHT EXCEPTION:', err);
});

app.whenReady().then(() => {
  createWindow();
  setImmediate(() => {
    getGameRoot();
    findJava(21);
  });
  startUpdateCheck();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// Pencere Kontrolleri
ipcMain.on('window-minimize', () => {
  if (mainWindow) mainWindow.minimize();
});

ipcMain.on('window-close', () => {
  if (mainWindow) mainWindow.close();
});

ipcMain.handle('get-update-state', () => updateState);
ipcMain.handle('load-settings', () => loadLauncherSettings());
ipcMain.on('save-settings', (event, settings) => {
  try {
    saveLauncherSettings(settings);
  } catch (err) {
    console.error('SETTINGS SAVE ERROR:', err);
    event.reply('settings-save-error', err.message);
  }
});

ipcMain.handle('list-minecraft-versions', async () => {
  if (minecraftVersionsCache) return { success: true, versions: minecraftVersionsCache };

  try {
    const response = await fetch('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json', {
      headers: { 'User-Agent': `AetherLauncher/${app.getVersion()}` }
    });
    if (!response.ok) {
      throw new Error(`Sürüm manifesti alınamadı: HTTP ${response.status}`);
    }

    const manifest = await response.json();
    const versions = Array.isArray(manifest?.versions)
      ? manifest.versions
          .filter((entry) => entry && entry.type === 'release' && /^\d+(?:\.\d+){1,2}$/.test(entry.id))
          .map((entry) => entry.id)
      : [];

    if (!versions.length) throw new Error('Sürüm manifestinde yayın sürümü bulunamadı.');
    minecraftVersionsCache = Array.from(new Set(versions));
    return { success: true, versions: minecraftVersionsCache };
  } catch (error) {
    return { success: false, error: error.message || 'Sürüm listesi alınamadı.' };
  }
});

ipcMain.on('download-update', () => {
  if (updateState.status !== 'available') return;
  publishUpdateState('downloading', `${updateState.version} güncellemesi indiriliyor...`, 0, updateState.version);
  try {
    autoUpdater.downloadUpdate().catch((err) => {
      publishUpdateState('error', `Güncelleme indirilemedi: ${err.message}`);
    });
  } catch (err) {
    publishUpdateState('error', `Güncelleme indirilemedi: ${err.message}`);
  }
});

ipcMain.on('defer-update', () => {
  if (updateState.status === 'available') publishUpdateState('ready');
});

ipcMain.on('continue-without-update', () => {
  if (updateState.status === 'error') publishUpdateState('ready');
});

ipcMain.handle('list-instances', () => {
  const registry = getInstanceRegistry();
  if (!activeInstanceId) activeInstanceId = registry.activeInstanceId;
  return {
    instances: registry.instances,
    activeInstanceId
  };
});

ipcMain.handle('create-instance', (event, name) => createInstance(name));

ipcMain.handle('select-instance', (event, instanceId) => {
  const registry = getInstanceRegistry();
  if (!registry.instances.some((instance) => instance.id === instanceId)) {
    return { success: false, error: 'Seçilen Minecraft instance bulunamadı.' };
  }
  registry.activeInstanceId = instanceId;
  saveInstanceRegistry(registry);
  activeInstanceId = instanceId;
  getGameRoot(instanceId);
  return { success: true, activeInstanceId: instanceId };
});

// Mod Klasörü & Yerel Mod Yönetimi
ipcMain.handle('open-mods-folder', async () => {
  const modsDir = path.join(getGameRoot(), 'mods');
  await shell.openPath(modsDir);
  return modsDir;
});

ipcMain.handle('open-resourcepacks-folder', async () => {
  const resourcePacksDir = path.join(getGameRoot(), 'resourcepacks');
  await shell.openPath(resourcePacksDir);
  return resourcePacksDir;
});

ipcMain.handle('open-game-folder', async () => {
  const root = getGameRoot();
  await shell.openPath(root);
  return root;
});

ipcMain.handle('get-customization', (event, { playerName } = {}) => {
  return getCustomizationTextures(getGameRoot(), playerName);
});

ipcMain.handle('apply-customization', async (event, {
  type,
  sourcePath,
  playerName,
  version,
  loader
} = {}) => {
  try {
    const name = validatePlayerName(playerName);
    const textureBuffer = validateCustomizationTexture(sourcePath, type);
    const gameRoot = getGameRoot();
    const log = (message) => event.sender.send('log', message);
    await installCustomSkinLoader(gameRoot, version, loader, log);

    const texturePath = getCustomizationTexturePath(gameRoot, type, name);
    fs.mkdirSync(path.dirname(texturePath), { recursive: true });
    fs.writeFileSync(texturePath, textureBuffer);
    log(`[CUSTOMIZATION] ${type === 'skin' ? 'Skin' : 'Cape'} kaydedildi: ${name}`);
    return { success: true, textures: getCustomizationTextures(gameRoot, name) };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('remove-customization', (event, { type, playerName } = {}) => {
  try {
    const name = validatePlayerName(playerName);
    const gameRoot = getGameRoot();
    const texturePath = getCustomizationTexturePath(gameRoot, type, name);
    if (fs.existsSync(texturePath)) fs.unlinkSync(texturePath);
    return { success: true, textures: getCustomizationTextures(gameRoot, name) };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('list-mods', () => {
  const modsDir = path.join(getGameRoot(), 'mods');
  const files = fs.readdirSync(modsDir);
  return files
    .filter((f) => f.endsWith('.jar') || f.endsWith('.jar.disabled'))
    .map((f) => ({
      filename: f,
      name: f.replace(/\.jar(\.disabled)?$/i, ''),
      enabled: f.endsWith('.jar')
    }));
});

ipcMain.handle('toggle-mod', (event, filename) => {
  const modsDir = path.join(getGameRoot(), 'mods');
  const fullPath = path.join(modsDir, filename);
  if (!fs.existsSync(fullPath)) return false;

  const newFilename = filename.endsWith('.jar')
    ? `${filename}.disabled`
    : filename.replace(/\.disabled$/i, '');

  fs.renameSync(fullPath, path.join(modsDir, newFilename));
  return true;
});

ipcMain.handle('delete-mod', (event, filename) => {
  const modsDir = path.join(getGameRoot(), 'mods');
  const fullPath = path.join(modsDir, filename);
  if (!fs.existsSync(fullPath)) return false;
  fs.unlinkSync(fullPath);
  return true;
});

ipcMain.handle('list-installed-modrinth', () => getInstalledModrinthKeys());

ipcMain.handle('list-installed-resourcepacks', () => getInstalledResourcePackKeys());

ipcMain.handle('list-resourcepacks', () => {
  const resourcePacksDir = path.join(getGameRoot(), 'resourcepacks');
  return fs.readdirSync(resourcePacksDir)
    .filter((filename) => filename.toLowerCase().endsWith('.zip'))
    .map((filename) => ({
      filename,
      name: filename.replace(/\.zip$/i, '')
    }));
});

ipcMain.handle('delete-resourcepack', (event, filename) => {
  if (
    typeof filename !== 'string' ||
    path.basename(filename) !== filename ||
    path.extname(filename).toLowerCase() !== '.zip'
  ) return false;
  const fullPath = path.join(getGameRoot(), 'resourcepacks', filename);
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) return false;
  fs.unlinkSync(fullPath);
  return true;
});

// Modrinth Arama
ipcMain.handle('search-modrinth', async (event, {
  query = '',
  version = '',
  loader = 'fabric',
  projectType = 'mod',
  page = 1
} = {}) => {
  try {
    const activeLoader = loader === 'forge' ? 'forge' : 'fabric';
    const activeProjectType = ['mod', 'resourcepack', 'modpack', 'shader'].includes(projectType)
      ? projectType
      : 'mod';
    const facets = [['project_type:' + activeProjectType]];
    if (activeProjectType === 'mod') facets.push([`categories:${activeLoader}`]);
    if (version && version.trim()) {
      facets.push([`versions:${version.trim()}`]);
    }

    const safePage = Math.max(1, Math.min(500, Number.parseInt(page, 10) || 1));
    const params = new URLSearchParams({
      query: query.trim(),
      limit: '20',
      offset: String((safePage - 1) * 20),
      index: query.trim() ? 'relevance' : 'downloads',
      facets: JSON.stringify(facets)
    });

    const res = await fetch(`https://api.modrinth.com/v2/search?${params.toString()}`, {
      headers: MODRINTH_HEADERS
    });

    if (!res.ok) {
      throw new Error(`Modrinth API hatası: HTTP ${res.status}`);
    }

    const data = await res.json();
    const hits = (data.hits || []).map((item) => ({
      projectId: item.project_id,
      slug: item.slug,
      title: item.title,
      description: item.description,
      author: item.author,
      downloads: item.downloads,
      iconUrl: item.icon_url || ''
    }));

    const installedKeys = activeProjectType === 'resourcepack'
      ? getInstalledResourcePackKeys()
      : [];
    return { success: true, hits, installedKeys, totalHits: Number(data.total_hits) || 0, page: safePage };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Modrinth Mod İndirme ve Kurma
ipcMain.handle('install-modrinth', async (event, { projectId, title, version = '', loader = 'fabric' } = {}) => {
  try {
    const activeLoader = loader === 'forge' ? 'forge' : 'fabric';
    const params = new URLSearchParams({
      loaders: JSON.stringify([activeLoader])
    });
    if (version && version.trim()) {
      params.set('game_versions', JSON.stringify([version.trim()]));
    }

    const res = await fetch(
      `https://api.modrinth.com/v2/project/${encodeURIComponent(projectId)}/version?${params.toString()}`,
      { headers: MODRINTH_HEADERS }
    );

    if (!res.ok) {
      throw new Error(`Mod sürüm bilgisi alınamadı: HTTP ${res.status}`);
    }

    const versions = await res.json();
    if (!Array.isArray(versions) || versions.length === 0) {
      throw new Error(`${title || projectId} için ${version} (${activeLoader}) uyumlu sürüm bulunamadı.`);
    }

    const resolvedVersions = [];
    const visitedVersions = new Set();
    const selectedVersionsByProject = new Map();

    async function resolveRequiredDependencies(modVersion) {
      if (!modVersion || !modVersion.id) {
        throw new Error('Modrinth sürüm bilgisi eksik.');
      }

      const projectKey = modVersion.project_id || modVersion.id;
      const selectedVersionId = selectedVersionsByProject.get(projectKey);
      if (selectedVersionId && selectedVersionId !== modVersion.id) {
        throw new Error(`${projectKey} için birbiriyle çakışan gerekli mod sürümleri bulundu.`);
      }
      selectedVersionsByProject.set(projectKey, modVersion.id);

      if (visitedVersions.has(modVersion.id)) return;
      visitedVersions.add(modVersion.id);

      for (const dependency of modVersion.dependencies || []) {
        if (dependency.dependency_type !== 'required') continue;

        let dependencyVersion;
        if (dependency.version_id) {
          const dependencyRes = await fetch(
            `https://api.modrinth.com/v2/version/${encodeURIComponent(dependency.version_id)}`,
            { headers: MODRINTH_HEADERS }
          );
          if (!dependencyRes.ok) {
            throw new Error(`Gerekli mod sürümü alınamadı: HTTP ${dependencyRes.status}`);
          }
          dependencyVersion = await dependencyRes.json();
        } else if (dependency.project_id) {
          const dependencyParams = new URLSearchParams({
            loaders: JSON.stringify([activeLoader])
          });
          if (version && version.trim()) {
            dependencyParams.set('game_versions', JSON.stringify([version.trim()]));
          }
          const dependencyRes = await fetch(
            `https://api.modrinth.com/v2/project/${encodeURIComponent(dependency.project_id)}/version?${dependencyParams.toString()}`,
            { headers: MODRINTH_HEADERS }
          );
          if (!dependencyRes.ok) {
            throw new Error(`Gerekli mod bilgisi alınamadı: HTTP ${dependencyRes.status}`);
          }
          const dependencyVersions = await dependencyRes.json();
          if (!Array.isArray(dependencyVersions) || dependencyVersions.length === 0) {
            throw new Error(`${dependency.project_id} için uyumlu gerekli mod sürümü bulunamadı.`);
          }
          dependencyVersion = dependencyVersions[0];
        } else {
          throw new Error('Modrinth gerekli mod kaydında sürüm veya proje kimliği bulunamadı.');
        }

        await resolveRequiredDependencies(dependencyVersion);
      }

      resolvedVersions.push(modVersion);
    }

    await resolveRequiredDependencies(versions[0]);

    const modsDir = path.join(getGameRoot(), 'mods');
    const installState = getModrinthInstallState();
    const installedFiles = [];
    for (const modVersion of resolvedVersions) {
      const files = Array.isArray(modVersion.files) ? modVersion.files : [];
      const modFile = files.find((file) => file.primary) || files[0];
      if (!modFile || !modFile.url || !modFile.filename) {
        throw new Error(`${modVersion.name || modVersion.project_id || 'Mod'} için indirilebilir dosya bulunamadı.`);
      }
      if (path.basename(modFile.filename) !== modFile.filename || /[\\/]/.test(modFile.filename)) {
        throw new Error('Modrinth dosya adı geçersiz.');
      }

      if (mainWindow) {
        mainWindow.webContents.send('log', `[MODRINTH] İndiriliyor: ${modFile.filename}`);
      }
      const fileRes = await fetch(modFile.url, { headers: MODRINTH_HEADERS });
      if (!fileRes.ok) {
        throw new Error(`${modFile.filename} indirilemedi: HTTP ${fileRes.status}`);
      }

      const arrayBuffer = await fileRes.arrayBuffer();
      fs.writeFileSync(path.join(modsDir, modFile.filename), Buffer.from(arrayBuffer));

      const modProjectId = modVersion.project_id || projectId;
      const installKey = JSON.stringify([modProjectId, version.trim(), activeLoader]);
      installState[installKey] = modFile.filename;
      fs.writeFileSync(
        path.join(getGameRoot(), 'modrinth-installed.json'),
        JSON.stringify(installState, null, 2),
        'utf8'
      );
      installedFiles.push(modFile.filename);

      if (mainWindow) {
        mainWindow.webContents.send('log', `[MODRINTH] Kuruldu: ${modFile.filename}`);
      }
    }

    return {
      success: true,
      filename: installedFiles[installedFiles.length - 1],
      installedFiles
    };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('install-resourcepack', async (event, { projectId, title, version = '' } = {}) => {
  try {
    const params = new URLSearchParams();
    if (version && version.trim()) {
      params.set('game_versions', JSON.stringify([version.trim()]));
    }

    const res = await fetch(
      `https://api.modrinth.com/v2/project/${encodeURIComponent(projectId)}/version?${params.toString()}`,
      { headers: MODRINTH_HEADERS }
    );
    if (!res.ok) {
      throw new Error(`Kaynak paketi sürüm bilgisi alınamadı: HTTP ${res.status}`);
    }

    const versions = await res.json();
    if (!Array.isArray(versions) || versions.length === 0) {
      throw new Error(`${title || projectId} için ${version} uyumlu sürüm bulunamadı.`);
    }

    const targetVersion = versions[0];
    const files = Array.isArray(targetVersion.files) ? targetVersion.files : [];
    const resourcePackFile = files.find((file) => file.primary) || files[0];
    if (!resourcePackFile || !resourcePackFile.url || !resourcePackFile.filename) {
      throw new Error('İndirilebilir kaynak paketi dosyası bulunamadı.');
    }
    if (
      path.basename(resourcePackFile.filename) !== resourcePackFile.filename ||
      /[\\/]/.test(resourcePackFile.filename) ||
      path.extname(resourcePackFile.filename).toLowerCase() !== '.zip'
    ) {
      throw new Error('Modrinth kaynak paketi dosya adı veya biçimi geçersiz (.zip gerekli).');
    }

    if (mainWindow) {
      mainWindow.webContents.send('log', `[MODRINTH] Kaynak paketi indiriliyor: ${resourcePackFile.filename}`);
    }
    const fileRes = await fetch(resourcePackFile.url, { headers: MODRINTH_HEADERS });
    if (!fileRes.ok) {
      throw new Error(`Kaynak paketi indirilemedi: HTTP ${fileRes.status}`);
    }

    const resourcePacksDir = path.join(getGameRoot(), 'resourcepacks');
    fs.writeFileSync(
      path.join(resourcePacksDir, resourcePackFile.filename),
      Buffer.from(await fileRes.arrayBuffer())
    );

    const installState = getResourcePackInstallState();
    installState[JSON.stringify([projectId, version.trim()])] = resourcePackFile.filename;
    fs.writeFileSync(
      path.join(getGameRoot(), 'modrinth-resourcepacks-installed.json'),
      JSON.stringify(installState, null, 2),
      'utf8'
    );

    if (mainWindow) {
      mainWindow.webContents.send('log', `[MODRINTH] Kaynak paketi kuruldu: ${resourcePackFile.filename}`);
    }

    return { success: true, filename: resourcePackFile.filename };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('install-modrinth-asset', async (event, { projectId, title, projectType, version = '' } = {}) => {
  try {
    if (!['modpack', 'shader'].includes(projectType)) throw new Error('Modrinth içerik türü geçersiz.');
    const params = new URLSearchParams();
    if (version.trim()) params.set('game_versions', JSON.stringify([version.trim()]));
    const versionRes = await fetch(`https://api.modrinth.com/v2/project/${encodeURIComponent(projectId)}/version?${params}`, { headers: MODRINTH_HEADERS });
    if (!versionRes.ok) throw new Error(`Modrinth sürüm bilgisi alınamadı: HTTP ${versionRes.status}`);
    const versions = await versionRes.json();
    const selected = versions[0];
    const files = selected?.files || [];
    const file = files.find((item) => item.primary) || files[0];
    const expectedExt = projectType === 'modpack' ? '.mrpack' : '.zip';
    if (!file?.url || !file.filename || path.extname(file.filename).toLowerCase() !== expectedExt) throw new Error(`${title || projectId} için indirilebilir ${expectedExt} dosyası bulunamadı.`);
    const downloadUrl = new URL(file.url);
    if (downloadUrl.protocol !== 'https:') throw new Error('Güvenli olmayan indirme adresi reddedildi.');
    const fileRes = await fetch(downloadUrl, { headers: MODRINTH_HEADERS });
    if (!fileRes.ok) throw new Error(`Dosya indirilemedi: HTTP ${fileRes.status}`);
    const buffer = Buffer.from(await fileRes.arrayBuffer());
    if (buffer.length > 1024 * 1024 * 1024) throw new Error('Modrinth dosyası 1 GB sınırını aşıyor.');
    const root = getGameRoot();
    if (projectType === 'shader') {
      const shaderDir = path.join(root, 'shaderpacks');
      fs.mkdirSync(shaderDir, { recursive: true });
      fs.writeFileSync(path.join(shaderDir, path.basename(file.filename)), buffer);
      return { success: true, filename: file.filename };
    }

    const archive = new AdmZip(buffer);
    const manifestEntry = archive.getEntry('modrinth.index.json');
    if (!manifestEntry) throw new Error('Modpack manifest dosyası bulunamadı.');
    const manifest = JSON.parse(manifestEntry.getData().toString('utf8'));
    const dependencies = manifest.dependencies || {};
    const mcVersion = dependencies.minecraft;
    const loader = dependencies['fabric-loader'] ? 'fabric' : dependencies.forge ? 'forge' : null;
    if (!mcVersion || !loader) throw new Error('Bu modpack Minecraft ve Fabric/Forge sürümü içermiyor.');

    const safeTarget = (relativePath) => {
      if (typeof relativePath !== 'string' || path.isAbsolute(relativePath) || /^[a-z]:/i.test(relativePath)) throw new Error('Modpack içinde geçersiz dosya yolu var.');
      const target = path.resolve(root, relativePath.replace(/[\\/]/g, path.sep));
      if (target !== root && !target.startsWith(root + path.sep)) throw new Error('Modpack dosyası instance dışına çıkıyor.');
      return target;
    };
    for (const item of manifest.files || []) {
      if (!item.path || !Array.isArray(item.downloads) || !item.downloads.length) throw new Error('Modpack dosya kaydı eksik.');
      const target = safeTarget(item.path);
      if (fs.existsSync(target)) continue;
      const url = new URL(item.downloads[0]);
      if (url.protocol !== 'https:') throw new Error('Güvenli olmayan mod dosyası adresi reddedildi.');
      const response = await fetch(url, { headers: MODRINTH_HEADERS });
      if (!response.ok) throw new Error(`${path.basename(target)} indirilemedi: HTTP ${response.status}`);
      const data = Buffer.from(await response.arrayBuffer());
      if (item.fileSize && data.length !== item.fileSize) throw new Error(`${path.basename(target)} dosya boyutu doğrulanamadı.`);
      const hash = item.hashes?.sha1;
      if (hash && crypto.createHash('sha1').update(data).digest('hex') !== hash) throw new Error(`${path.basename(target)} dosya doğrulaması başarısız.`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
    }
    for (const entry of archive.getEntries()) {
      if (!entry.entryName.startsWith('overrides/') || entry.isDirectory) continue;
      const target = safeTarget(entry.entryName.slice('overrides/'.length));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, entry.getData());
    }
    const loaderVersion = loader === 'fabric' ? dependencies['fabric-loader'] : dependencies.forge;
    fs.writeFileSync(path.join(root, 'modrinth-modpack.json'), JSON.stringify({ projectId, title, versionId: selected.id, minecraft: mcVersion, loader, loaderVersion }, null, 2), 'utf8');
    return { success: true, filename: file.filename, minecraft: mcVersion, loader, loaderVersion };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Microsoft OAuth Girişi
ipcMain.handle('login-microsoft', async () => {
  try {
    const authManager = new Auth('select_account');
    const xboxManager = await authManager.launch('electron', (info) => {
      console.log('[MSMC]', info);
    });
    const token = await xboxManager.getMinecraft();

    currentAuth = token.mclc();
    return {
      success: true,
      username: currentAuth.name,
      uuid: currentAuth.uuid
    };
  } catch (err) {
    console.error('LOGIN ERROR FULL:', err);
    const message =
      (typeof err === 'string' && err) ||
      err?.message ||
      err?.error ||
      (err && typeof err === 'object' && Object.keys(err).length > 0 ? JSON.stringify(err) : null) ||
      'Giriş penceresi tamamlanmadan kapatıldı veya iptal edildi.';
    return { success: false, error: message };
  }
});

// Oyunu Başlatma
ipcMain.on('launch-game', async (event, options = {}) => {
  const log = (msg) => event.reply('log', msg);
  const setState = (state) => event.reply('launch-state', state);

  if (activeGameProcess) {
    log('[HATA] Minecraft zaten çalışıyor.');
    setState('running');
    return;
  }

  const useOffline = Boolean(options.offlineMode);
  const offlineName = String(options.offlineUsername || 'Elonova').trim() || 'Elonova';
  const versionNumber = String(options.version || '1.21.4').trim() || '1.21.4';
  const ramGb = Math.max(2, Math.min(32, parseInt(options.ram, 10) || 8));
  const loaderType = String(options.loader || 'vanilla').toLowerCase();
  const forgeJarPath = String(options.forgeJarPath || '').trim();
  const instanceId = String(options.instanceId || '').trim();

  let authToUse = null;

  if (useOffline) {
    if (!/^[A-Za-z0-9_]{1,16}$/.test(offlineName)) {
      log('[HATA] Çevrimdışı oyuncu adı 1-16 karakter olmalı; yalnızca harf, sayı ve _ kullanabilirsin.');
      setState('idle');
      return;
    }
    authToUse = Authenticator.getAuth(offlineName);
  } else {
    if (!currentAuth) {
      log('[HATA] Önce Microsoft hesabınla giriş yapmalısın veya Çevrimdışı Modu seç.');
      setState('idle');
      return;
    }
    authToUse = currentAuth;
  }

  setState('preparing');
  let gameRoot;
  try {
    gameRoot = getGameRoot(instanceId || undefined);
  } catch (err) {
    log(`[HATA] Instance açılamadı: ${err.message}`);
    setState('idle');
    return;
  }
  const javaMajor = requiredJavaMajor(versionNumber);
  let detectedJava;
  let javaBin;
  try {
    detectedJava = await ensureJavaRuntime(javaMajor, log);
    javaBin = getJavaExecutable(detectedJava);
    log(`[LAUNCHER] Minecraft ${versionNumber} için Java ${javaMajor} seçildi: ${detectedJava}`);
  } catch (err) {
    log(`[HATA] Gerekli Java ${javaMajor} hazırlanamadı: ${err.message}`);
    setState('idle');
    return;
  }

  let versionConfig = {
    number: versionNumber,
    type: 'release'
  };

  try {
    let modpackConfig = null;
    const modpackConfigPath = path.join(gameRoot, 'modrinth-modpack.json');
    if (fs.existsSync(modpackConfigPath)) {
      try { modpackConfig = JSON.parse(fs.readFileSync(modpackConfigPath, 'utf8')); } catch { modpackConfig = null; }
    }
    if (loaderType === 'fabric') {
      const requestedLoader = modpackConfig?.minecraft === versionNumber && modpackConfig.loader === 'fabric'
        ? modpackConfig.loaderVersion
        : '';
      const fabricProfileId = await installFabric(versionNumber, gameRoot, log, requestedLoader, useOffline);
      versionConfig = {
        number: versionNumber,
        type: 'release',
        custom: fabricProfileId
      };
    } else if (loaderType === 'forge') {
      const cachedForgeProfile = useOffline ? findCachedForgeProfile(gameRoot, versionNumber) : null;
      const forgeProfileId = cachedForgeProfile || await installForgeFromJar(forgeJarPath, gameRoot, javaBin, log);
      if (cachedForgeProfile) log(`[FORGE] Çevrimdışı önbellekteki profil kullanılıyor: ${cachedForgeProfile}`);
      versionConfig = {
        number: versionNumber,
        type: 'release',
        custom: forgeProfileId
      };
    }
  } catch (err) {
    log(`[HATA] Modloader kurulumu başarısız: ${err.message}`);
    setState('idle');
    return;
  }

  setState('launching');
  const launcher = new Client();

  const launchOptions = {
    authorization: authToUse,
    root: gameRoot,
    version: versionConfig,
    memory: {
      max: `${ramGb}G`,
      min: '2G'
    }
  };

  if (detectedJava) {
    launchOptions.javaPath = detectedJava;
  }

  launcher.on('progress', (e) => {
    event.reply('progress', {
      type: e.type,
      task: e.task,
      total: e.total
    });
  });

  launcher.on('debug', (e) => {
    log(`[DEBUG] ${e}`);
  });

  launcher.on('data', (e) => {
    setState('running');
    log(`[OYUN] ${e}`);
  });

  launcher.on('close', (code) => {
    activeGameProcess = null;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
    setState('idle');
    log(`[LAUNCHER] Oyun kapandı (Çıkış kodu: ${code})`);
  });

  launcher.on('error', (err) => {
    activeGameProcess = null;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
    log(`[HATA] Minecraft başlatılamadı: ${err.message}`);
    setState('idle');
  });

  try {
    const gameProcess = await launcher.launch(launchOptions);
    if (!gameProcess || gameProcess.pid === undefined) {
      setState('idle');
      return;
    }
    activeGameProcess = gameProcess;
    gameProcess.on('error', (err) => {
      activeGameProcess = null;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.show();
        mainWindow.focus();
      }
      log(`[HATA] Minecraft başlatılamadı: ${err.message}`);
      setState('idle');
    });
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.hide();
    }
  } catch (err) {
    log(`[HATA] Başlatma tamamlanamadı: ${err.message}`);
    setState('idle');
  }
});
