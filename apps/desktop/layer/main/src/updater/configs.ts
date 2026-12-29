import { DEV, MICROSOFT_STORE_BUILD, MODE, ModeEnum } from "@follow/shared/constants"

const isStoreDistribution = Boolean(process.mas || MICROSOFT_STORE_BUILD)

export const appUpdaterConfig = {
  // Disable renderer hot update will trigger app update when available
  enableRenderHotUpdate: !DEV && MODE !== ModeEnum.staging,
  enableCoreUpdate: !isStoreDistribution,

  // Disable app update will also disable renderer hot update and core update
  enableAppUpdate: true,
  enableDistributionStoreUpdate: isStoreDistribution,

  /**
   * Self-hosted generic feed (same approach as 灵感笔记): the release script uploads
   * `latest-mac.yml` plus the versioned zip to this directory on Qiniu, and
   * electron-updater reads `resources/app-update.yml` for the provider. When it is
   * set, the Folo manifest/policy endpoints are not used at all.
   */
  selfHostedUpdateUrl:
    process.env.DITING_UPDATE_URL?.trim() || "https://res.7373.com.cn/diting/updates/",

  app: {
    autoCheckUpdate: true,
    autoDownloadUpdate: true,
    /** Delay the first check so it does not compete with window bootstrap. */
    firstCheckDelay: 10 * 1000,
    /** Every 4 hours, like 灵感笔记. */
    checkUpdateInterval: 4 * 60 * 60 * 1000,
  },
}
