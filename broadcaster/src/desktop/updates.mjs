// Only release builds instantiate this. OS-level signature verification and
// installer hashes are enforced by electron-updater. The renderer can neither
// provide a feed URL nor trigger an install while the laptop is in use.
export class IdleUpdates {
  constructor(updater, idle) {
    this.updater = updater;
    this.idle = idle;
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.allowDowngrade = false;
    updater.allowPrerelease = false;
    this.state = null;
    this.busy = false;
    this.next = 0;
    updater.on('error', () => this.failure());
  }
  failure() {
    this.state = { error: 'Update unavailable. Your installed version is unchanged.' };
    this.next = Date.now() + 30 * 60_000;
  }
  async check() {
    if (!this.idle() || this.busy || this.state?.version || Date.now() < this.next) return;
    this.next = Date.now() + 6 * 60 * 60_000;
    this.busy = true;
    try {
      const result = await this.updater.checkForUpdates();
      if (result?.isUpdateAvailable) {
        this.state = { version: result.updateInfo.version };
        this.token = result.cancellationToken;
      } else this.state = null;
    } catch { this.failure(); }
    finally { this.busy = false; }
  }
  async install() {
    if (!this.idle() || this.busy || !this.state?.version) throw new Error('Finish setup, recordings and uploads before updating.');
    this.busy = true;
    try {
      const paths = await this.updater.downloadUpdate(this.token);
      if (!paths?.length || !this.state?.version) throw new Error('Update verification failed.');
      if (!this.idle()) throw new Error('Wait until this laptop is idle to restart.');
      this.updater.quitAndInstall();
    } catch (error) {
      this.failure();
      throw error;
    } finally { this.busy = false; }
  }
}
