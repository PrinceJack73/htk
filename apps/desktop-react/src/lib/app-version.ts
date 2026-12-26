import packageJson from '../../package.json';

/** Version shared by the renderer bundle and Electron's app.getVersion(). */
export const APP_VERSION = packageJson.version;
