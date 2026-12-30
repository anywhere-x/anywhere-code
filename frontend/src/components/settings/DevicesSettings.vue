<template>
  <div class="settings-section">
    <div class="devices-overview">
      <p>{{ t('settings.devices.subtitle') }}</p>
      <span v-if="store.managedDevices.length">{{ t('settings.devices.summary', { total: store.managedDevices.length }) }}<span class="overview-divider">·</span>{{ t('settings.devices.onlineCount', { online: onlineDeviceCount }) }}</span>
    </div>

    <div v-if="displayedDevices.length" class="devices-grid" role="group" :aria-label="t('settings.tabs.devices')">
      <article v-for="row in displayedDevices" :key="row.id" class="device-card" :class="{ 'is-disabled': !row.enabled }">
        <header class="device-card-header">
          <div class="device-icon-well"><DeviceTypeIcon :type="row.type" /></div>
          <div class="device-card-heading">
            <h3 :title="deviceDisplayName(row)">{{ deviceDisplayName(row) }}</h3>
            <!-- What kind of device it is, and how it is doing right now, sit together under its name. -->
            <div class="device-card-subline">
              <span>{{ deviceTypeLabel(row.type, row.base_url) }}</span>
              <el-tooltip :disabled="!deviceStatusError(row) || !row.enabled" :content="deviceStatusError(row)" placement="top">
                <span class="device-presence" :class="{ 'is-online': isDeviceCardOnline(row), 'is-incompatible': row.enabled && hasIncompatibleRuntime(row) }">
                  <i aria-hidden="true"></i><span>{{ deviceCardPresenceLabel(row) }}</span>
                </span>
              </el-tooltip>
            </div>
          </div>
          <div class="device-card-actions">
            <el-dropdown
              v-if="isSupportedDevice(row) || !row.managed_by"
              class="device-card-menu-trigger"
              trigger="click"
              placement="bottom-end"
              popper-class="device-card-menu"
              @command="(command: unknown) => handleDeviceMenuCommand(row, command)"
            >
              <el-button text class="device-more-button" :icon="MoreFilled" :aria-label="t('settings.devices.moreActionsAria', { name: deviceDisplayName(row) })" :title="t('settings.devices.moreActions')" aria-haspopup="menu" />
              <template #dropdown>
                <el-dropdown-menu>
                  <!-- Manage -->
                  <el-dropdown-item v-if="canCopyDeviceShare(row)" command="copy" :icon="CopyDocument" :disabled="!!copyingDevice">{{ t('settings.devices.share.copy') }}</el-dropdown-item>
                  <el-dropdown-item v-if="isSupportedDevice(row)" command="edit" :icon="Edit">{{ t('settings.devices.edit') }}</el-dropdown-item>
                  <el-dropdown-item v-if="canManageManualRuntime(row)" command="recheck" :icon="RefreshRight" :disabled="!row.enabled || store.deviceStatusLoading">
                    {{ t('settings.devices.https.recheck') }}
                  </el-dropdown-item>
                  <el-dropdown-item v-else-if="isSupportedDevice(row) && !isBuiltinLocal(row) && !deviceNeedsSourceEngine(row)" command="test" :icon="Connection" :disabled="!row.enabled || deviceActionsBusy">
                    {{ t('settings.devices.testConnection') }}
                  </el-dropdown-item>
                  <el-dropdown-item v-if="row.enabled && deviceNeedsSourceEngine(row) && router" command="engine-settings" :icon="Setting">
                    {{ t('settings.devices.share.engineSettings') }}
                  </el-dropdown-item>
                  <el-dropdown-item v-if="canManageManualRuntime(row)" command="uninstall-runtime" :icon="Delete" divided
                    :disabled="runtimeActionsDisabled(row)">{{ t('settings.devices.httpsUninstall.menu') }}</el-dropdown-item>
                  <el-dropdown-item v-if="isSupportedDevice(row) && !row.managed_by && !isBuiltinLocal(row)" command="toggle-enabled" :icon="SwitchButton" divided :disabled="togglingDevices.has(row.id)">
                    {{ t(row.enabled ? 'settings.devices.https.disableInAnywhere' : 'settings.devices.https.enableInAnywhere') }}
                  </el-dropdown-item>
                  <!-- Destructive, on its own -->
                  <el-dropdown-item v-if="!row.managed_by" command="delete" :icon="Delete" divided class="device-menu-danger">{{ t('settings.devices.delete') }}</el-dropdown-item>
                </el-dropdown-menu>
              </template>
            </el-dropdown>
          </div>
        </header>

        <p v-if="deviceDisplayDescription(row).trim()" class="device-description" :title="deviceDisplayDescription(row)">{{ deviceDisplayDescription(row) }}</p>

        <!-- One primary action, chosen by the card's state. Mutually exclusive actions never appear together. -->
        <div v-if="primaryRuntimeAction(row)" class="device-card-action-row">
          <el-button
            class="device-primary-action" :class="`is-${primaryRuntimeAction(row)}`"
            size="small" :type="primaryRuntimeAction(row) === 'upgrade' ? 'warning' : 'primary'" :plain="primaryRuntimeAction(row) !== 'upgrade'"
            :icon="primaryRuntimeAction(row) === 'start' ? VideoPlay : primaryRuntimeAction(row) === 'stop' ? VideoPause : Upload"
            :disabled="runtimeActionsDisabled(row)" :loading="runtimeActionPending(row)"
            :aria-label="t(primaryActionLabelKey(row))" @click="runPrimaryRuntimeAction(row)"
          >{{ t(primaryActionLabelKey(row)) }}</el-button>
        </div>

        <footer v-if="deviceLocation(row) || isManualHttpsRuntime(row) || deviceProtocolLabelKey(row)" class="device-card-footer">
          <dl v-if="deviceProtocolLabelKey(row)" class="device-connection" data-device-protocol>
            <dt>{{ t('settings.devices.protocol.label') }}</dt>
            <dd>{{ deviceProtocolLabel(row, deviceProtocolLabelKey(row)!) }}</dd>
          </dl>
          <dl v-if="deviceLocation(row)" class="device-connection">
            <dt>{{ t(deviceLocationLabelKey(row)) }}</dt>
            <dd>
              <span v-if="deviceLocationEngine(row)" class="device-engine-name" :title="deviceLocationEngine(row)">{{ deviceLocationEngine(row) }}</span>
              <code v-if="row.type === 'local' && row.config?.root_path"><TailPath :path="row.config.root_path" /></code>
              <code v-else :title="deviceLocation(row)">{{ deviceLocation(row) }}</code>
            </dd>
          </dl>
          <dl v-if="isManualHttpsRuntime(row)" class="device-connection">
            <dt>{{ t('settings.devices.httpsAutostart.label') }}</dt>
            <dd>{{ t(httpsAutostartStatusKey(row.https_autostart)) }}</dd>
          </dl>
        </footer>
        <WindowsSandboxAccount v-if="isBuiltinLocal(row)" />
      </article>
    </div>
    <div v-else class="devices-empty">
      <div class="devices-empty-icon"><ChatIcon name="monitor" /></div>
      <h3>{{ t('settings.devices.emptyTitle') }}</h3>
      <p>{{ t('settings.devices.emptyHint') }}</p>
    </div>

    <el-dialog
      v-model="showDeviceDialog"
      :title="editingId !== null ? t('settings.devices.edit') : t('settings.create.devices')"
      width="min(var(--size-180), calc(100vw - var(--size-8)))"
      class="device-editor-dialog"
      top="6vh"
      destroy-on-close
      :show-close="!savingDevice"
      :close-on-click-modal="!savingDevice && !sharePopoverOpen"
      :close-on-press-escape="!savingDevice && !sharePopoverOpen"
      :before-close="beforeDeviceEditorClose"
      @close="closeDeviceEditor"
      @closed="!showDeviceDialog && clearDeviceEditor()"
    >
      <!-- The head stays put: which kind of device is being added, and for an installation, how far along it is. -->
      <div v-if="showDeviceDialog && editingId === null && !httpsInstallConfirmation && !deviceCreation && !rootAccountSetup && !switchingToCreatedAccount" class="device-create-toolbar">
        <div class="device-create-tabs" role="tablist" :aria-label="t('settings.devices.deviceTypeAria')">
          <button
            v-for="tab in deviceCreateTabs" :id="`${deviceCreatePanel}-${tab.type}`" :key="tab.type" type="button" role="tab"
            :aria-controls="deviceCreatePanel" :aria-selected="deviceForm.type === tab.type" :tabindex="deviceForm.type === tab.type ? 0 : -1"
            :disabled="savingDevice" @click="setCreateDeviceType(tab.type)" @keydown="onCreateDeviceTabKey($event, tab.type)"
          >
            {{ t(tab.label) }}
          </button>
        </div>
        <DeviceShareIntake v-model:open="sharePopoverOpen" :disabled="savingDevice" @apply="fillSharedDevice" />
      </div>
      <!-- What the chosen kind of device is, said once under the tabs that chose it. -->
      <!-- What the chosen kind of device is, said once under the tabs that chose it. -->
      <p v-if="editingId === null && deviceCreation?.stage !== 'confirmed'" class="device-kind-intro">{{ t(deviceKindIntroKey) }}</p>
      <InstallSteps v-if="isHttpsInstallWizard" :current="installWizardStep" :with-account="installWizardWithAccount" />
      <!-- Which Engine carries out the installation is context for everything below, so it closes the head. -->
      <p v-if="isHttpsInstallWizard" class="device-kind-context" :class="{ 'is-error': !installEngine }">
        <el-icon aria-hidden="true"><Engine /></el-icon>
        <template v-if="installEngine">{{ t('settings.devices.httpsInstall.usingEngine', { name: engineDisplayName(installEngine, installEngine.endpoint) }) }}</template>
        <template v-else>{{ t('settings.devices.httpsInstall.chooseEngine') }}</template>
      </p>
      <!-- Only the configuration scrolls. The head above and the footer below stay where they are. -->
      <div class="device-editor-scroll">
      <el-tabs v-if="editingDevice && editingDevice.type !== 'ssh'" v-model="deviceEditorTab" class="device-editor-tabs">
        <el-tab-pane :label="t('settings.devices.tabBasic')" name="basic" />
        <el-tab-pane :label="t('settings.devices.tabPermissions')" name="permissions" />
        <el-tab-pane :label="t('settings.devices.tabEnvironment')" name="environment" />
      </el-tabs>
      <p v-if="deviceCreation?.stage === 'confirmed' && !deviceFormError" class="editor-intro" role="status">{{ t('settings.devices.added') }}</p>
      <section v-if="isHttpsInstallWizard && installWizardStep === 'verify' && httpsInstallConfirmation && httpsInstallDraft" class="editor-section ssh-host-confirmation" :aria-busy="savingDevice">
        <p class="editor-intro">{{ t('settings.devices.httpsInstall.verifyHost', { address: sshHostAddress(httpsInstallConfirmation.host, httpsInstallConfirmation.port) }) }}</p>
        <dl class="https-install-summary">
          <dt>{{ t('settings.devices.ssh.username') }}</dt>
          <dd><code>{{ deviceForm.username }}</code></dd>
          <dt>{{ t('settings.devices.httpsInstall.fingerprint') }}</dt>
          <dd><code>{{ httpsInstallConfirmation.fingerprint }}</code></dd>
          <dt>{{ t('settings.devices.httpsInstall.serviceAddress') }}</dt>
          <dd><code>{{ httpsInstallAddress }}</code></dd>
          <dt>{{ t('settings.devices.httpsInstall.engine') }}</dt>
          <dd>{{ engineDisplayName(httpsInstallDraft.engine) }} · {{ httpsInstallDraft.engine.endpoint }}</dd>
          <dt>{{ t('settings.devices.rootPathLabel') }}</dt>
          <dd><code>{{ httpsInstallDraft.input.root_path }}</code></dd>
        </dl>
        <!-- Trust needs an explicit action in the footer, not an implicit form submit. -->
        <el-form v-if="httpsInstallConfirmation.password_remembered" :disabled="savingDevice" label-position="top" @submit.prevent>
          <p class="editor-hint" role="status">{{ t('settings.devices.ssh.passwordRemembered', { username: deviceForm.username }) }}</p>
        </el-form>
        <el-form v-else :disabled="savingDevice" label-position="top" @submit.prevent>
          <el-form-item :label="t('settings.devices.ssh.password')" required>
            <el-input v-model="httpsInstallPassword" type="password" autocomplete="new-password" />
          </el-form-item>
          <el-checkbox v-if="sshPasswordCanBeRemembered" v-model="httpsInstallRememberPassword">{{ t('settings.devices.ssh.rememberPassword') }}</el-checkbox>
        </el-form>
      </section>
      <section v-if="showRootRiskConfirm" class="editor-section ssh-host-confirmation" :aria-busy="savingDevice">
        <p class="editor-intro" role="alert">{{ t('settings.devices.httpsInstall.rootRiskWarning') }}</p>
        <el-form :disabled="savingDevice" label-position="top" @submit.prevent>
          <el-button type="danger" :disabled="savingDevice" @click="acceptRootRisk">
            {{ t('settings.devices.httpsInstall.rootRiskAccept') }}
          </el-button>
          <el-button :disabled="savingDevice" @click="showRootRiskConfirm = false; rootRiskAccepted = false">
            {{ t('common.cancel') }}
          </el-button>
        </el-form>
      </section>
      <section v-else-if="isHttpsInstallWizard && installWizardStep === 'account' && rootAccountSetup && httpsInstallConfirmation" class="editor-section ssh-host-confirmation" :aria-busy="savingDevice">
        <p class="editor-intro" role="status">{{ t('settings.devices.httpsInstall.rootRefused', { address: sshHostAddress(httpsInstallConfirmation.host, httpsInstallConfirmation.port) }) }}</p>
        <el-form :disabled="savingDevice" label-position="top" @submit.prevent>
          <el-form-item :label="t('settings.devices.httpsInstall.accountName')" required>
            <el-input v-model="rootAccountSetup.username" placeholder="anywhere" maxlength="32" />
            <p class="editor-hint">{{ t('settings.devices.httpsInstall.accountNameHint') }}</p>
          </el-form-item>
          <el-form-item :label="t('settings.devices.httpsInstall.accountPassword')" required>
            <el-input v-model="rootAccountSetup.password" type="password" autocomplete="new-password" />
            <p class="editor-hint">{{ t('settings.devices.httpsInstall.accountPasswordHint') }}</p>
          </el-form-item>
          <el-form-item :label="t('settings.devices.ssh.password')" required>
            <el-input v-model="httpsInstallPassword" type="password" autocomplete="new-password" />
            <p class="editor-hint">{{ t('settings.devices.httpsInstall.rootPasswordHint') }}</p>
          </el-form-item>
          <el-checkbox v-model="httpsInstallRememberPassword">{{ t('settings.devices.ssh.rememberNewPassword') }}</el-checkbox>
        </el-form>
      </section>
      <!-- The form is the wizard's first step; for every other device kind it is the whole dialog. -->
      <section
        v-else-if="deviceCreation?.stage !== 'confirmed' && (!isHttpsInstallWizard || installWizardStep === 'target')" v-show="deviceEditorTab === 'basic'"
        :id="editingId === null ? deviceCreatePanel : undefined"
        :role="editingId === null ? 'tabpanel' : undefined"
        :aria-labelledby="editingId === null ? `${deviceCreatePanel}-${deviceForm.type}` : undefined"
      >
      <p v-if="editingDevice?.managed_by" class="editor-hint">{{ t('settings.devices.managedReadonly') }}</p>
      <p v-if="pastedDevice && importEngine" class="device-import-hint" role="status">
        {{ t('settings.devices.share.usingEngine', { name: engineDisplayName(importEngine) }) }}
      </p>
      <div v-else-if="pastedDevice" class="device-import-hint">
        <span role="status">{{ t(importEngineGuidance) }}</span>
        <RouterLink :to="{ name: 'settings-engines' }" @click="cancelDeviceEditor">{{ t('settings.devices.share.engineSettings') }}</RouterLink>
      </div>
      <p v-if="pastedTokenMissing" class="device-import-hint" role="alert">{{ t('settings.devices.share.reenterToken') }}</p>
      <div v-if="editingDevice && deviceForm.type !== 'local'" class="device-type-summary">
        <DeviceTypeIcon :type="deviceForm.type" class="type-option-icon" />
        <span class="type-option-copy">
          <strong>{{ deviceTypeLabel(editingDevice.type, editingDevice.base_url) }}</strong>
          <small v-if="isInstalledHttpsDevice(editingDevice)">{{ t('settings.devices.https.installedHint') }}</small>
        </span>
      </div>
      <el-form :disabled="!!editingDevice?.managed_by || savingDevice || !!deviceCreation" label-position="top" class="device-editor" @submit.prevent="saveDevice">
        <section class="editor-section">
          <div class="editor-section-heading"><span>{{ t('settings.devices.basicInfo') }}</span></div>
          <el-form-item :label="t('settings.devices.nameLabel')" required>
            <el-input v-if="editingDevice?.managed_by" :model-value="deviceDisplayName(editingDevice)" :placeholder="t('settings.devices.namePlaceholder')" maxlength="100" />
            <el-input v-else v-model="deviceForm.name" :placeholder="t('settings.devices.namePlaceholder')" maxlength="100" />
          </el-form-item>
          <el-form-item v-if="deviceForm.type !== 'https-install'" :label="t('settings.devices.descriptionLabel')">
            <el-input v-if="editingDevice?.managed_by" :model-value="deviceDisplayDescription(editingDevice)" type="textarea" :rows="2" :placeholder="t('settings.devices.descriptionPlaceholder')" />
            <el-input v-else v-model="deviceForm.description" type="textarea" :rows="2" :placeholder="t('settings.devices.descriptionPlaceholder')" />
          </el-form-item>
        </section>

        <section class="editor-section">
          <div class="editor-section-heading"><span>{{ t(isInstalledHttpsDevice(editingDevice) ? 'settings.devices.https.serviceSettings' : 'settings.devices.connectionSection') }}</span></div>
          <!-- Basic settings carry only what it takes to reach the device. Everything else sits under Advanced. -->
          <template v-if="deviceForm.type === 'http'">
            <el-form-item :label="t('settings.devices.baseUrlLabel')" required>
              <el-input v-model="deviceForm.base_url" placeholder="https://device.example.com:9443" />
            </el-form-item>
            <el-form-item v-if="!unchangedLegacyHttp && !editingDevice?.managed_by" :label="t('settings.devices.https.token')" :required="editingId === null || !!pastedDevice">
              <el-input v-model="deviceForm.device_token" type="password" autocomplete="new-password"
                :placeholder="editingDevice?.device_token_configured || editingDevice?.headers_configured ? t('settings.devices.ws.keepToken') : t('settings.devices.https.tokenPlaceholder')" />
            </el-form-item>
            <p v-if="httpsCredentialError" class="editor-error" role="alert">{{ httpsCredentialError }}</p>
            <p v-if="editingId !== null && !pastedDevice && !unchangedLegacyHttp" class="editor-hint">{{ t('settings.devices.https.credentialsHint') }}</p>
          </template>
          <template v-else-if="deviceForm.type === 'https-install'">
            <el-form-item :label="t('settings.devices.ssh.host')" required>
              <el-input v-model="deviceForm.host" placeholder="server.example.com" />
            </el-form-item>
            <el-form-item :label="t('settings.devices.ssh.username')" required>
              <el-input v-model="deviceForm.username" placeholder="ubuntu" />
            </el-form-item>
            <!-- What the target machine must be is said before anything is typed, not found out by failing. -->
            <p class="editor-hint">{{ t('settings.devices.httpsInstall.targetRequirements') }}</p>
          </template>
          <template v-else-if="deviceForm.type === 'ws'">
            <!-- A WebSocket device belongs to an Engine that is already configured. Choosing it supplies the
                 address and the product, which therefore cannot be typed wrong. -->
            <el-form-item :label="t('settings.devices.ws.engine')" required>
              <el-select v-if="editingId === null" v-model="wsEngineId" class="ws-engine-select" :placeholder="t('settings.devices.ws.chooseEngine')" :disabled="!wsEngineChoices.length">
                <el-option v-for="engine in wsEngineChoices" :key="engine.connection_id" :value="engine.connection_id" :label="engineDisplayName(engine, engine.endpoint)" />
              </el-select>
              <el-input v-else :model-value="wsEngineName" disabled />
              <p v-if="editingId === null && !wsEngineChoices.length" class="editor-hint" role="status">
                {{ t('settings.devices.ws.noEngines') }}
                <RouterLink :to="{ name: 'settings-engines' }" @click="cancelDeviceEditor">{{ t('settings.devices.ws.addEngine') }}</RouterLink>
              </p>
            </el-form-item>
            <el-form-item :label="t('settings.devices.ws.endpoint')" required>
              <el-input v-model="deviceForm.ws.endpoint" placeholder="dep_…" />
            </el-form-item>
            <el-form-item v-if="!editingDevice?.managed_by" :label="t('settings.devices.ws.token')" :required="editingId === null">
              <el-input v-model="deviceForm.device_token" type="password" autocomplete="new-password" :placeholder="editingDevice?.device_token_configured ? t('settings.devices.ws.keepToken') : undefined" />
            </el-form-item>
            <!-- The chosen Engine is asked right away whether this endpoint and token reach a live device. -->
            <p v-if="wsCheck.state === 'checking'" class="editor-hint" role="status">{{ t('settings.devices.ws.checking') }}</p>
            <p v-else-if="wsCheck.state === 'ok'" class="ws-check-result is-ok" role="status">
              <ChatIcon name="check" />{{ t('settings.devices.ws.checkOk', wsCheckDetail) }}
            </p>
            <p v-else-if="wsCheck.state === 'failed'" class="ws-check-result is-failed" role="alert">
              <ChatIcon name="close" />{{ wsCheck.message }}
            </p>
          </template>

          <template v-if="deviceForm.type === 'local' || unchangedLegacyHttp">
            <el-form-item :label="t('settings.devices.rootPathLabel')" required>
              <el-input v-model="deviceForm.root_path" :placeholder="t('settings.devices.rootPathPlaceholder')" />
            </el-form-item>
            <p class="editor-hint">{{ t('settings.devices.rootPathHint') }}</p>
            <p v-if="deviceForm.type === 'local'" class="editor-hint">{{ t('settings.devices.localHint') }}</p>
          </template>

          <!-- A full-width disclosure row: the label on the left, the arrow on the right, and the whole row highlights. -->
          <button type="button" class="advanced-toggle" :aria-expanded="advancedOpen" @click="advancedOpen = !advancedOpen">
            <span>{{ t('settings.devices.advancedSettings') }}</span>
            <el-icon class="advanced-toggle-arrow" :class="{ 'is-open': advancedOpen }"><ArrowRight /></el-icon>
          </button>
          <div v-if="advancedOpen" class="ssh-advanced-fields">
            <div v-if="deviceForm.type === 'https-install'" class="ssh-port-fields">
              <el-form-item :label="t('settings.devices.ssh.port')" required>
                <el-input v-model="deviceForm.port" inputmode="numeric" />
              </el-form-item>
              <el-form-item :label="t('settings.devices.httpsInstall.port')" required>
                <el-input v-model="deviceForm.https_port" inputmode="numeric" />
              </el-form-item>
            </div>
            <el-form-item v-if="deviceForm.type === 'http' && !unchangedLegacyHttp" :label="t('settings.devices.https.caPem')">
              <el-input v-model="deviceForm.tls_ca_pem" type="textarea" :rows="3" placeholder="-----BEGIN CERTIFICATE-----" spellcheck="false" />
            </el-form-item>
            <el-form-item v-if="deviceForm.type !== 'local' && !unchangedLegacyHttp" :label="t('settings.devices.rootPathLabel')" required>
              <el-input v-model="deviceForm.root_path" :placeholder="t(deviceForm.type === 'http' ? 'settings.devices.rootPathPlaceholder' : 'settings.devices.ssh.rootPathPlaceholder')" />
            </el-form-item>
            <p v-if="deviceForm.type === 'https-install'" class="editor-hint">{{ t('settings.devices.httpsInstall.rootHint') }}</p>
            <p v-else-if="deviceForm.type === 'http' || deviceForm.type === 'ws'" class="editor-hint">{{ t('settings.devices.rootPathHint') }}</p>
          </div>
        </section>
      </el-form>
      </section>
      <p v-if="deviceFormError && deviceEditorTab === 'basic'" class="editor-error" role="alert">{{ deviceFormError }}</p>
      <section v-if="editingDevice && editingDevice.type !== 'ssh'" v-show="deviceEditorTab === 'permissions'" class="device-permissions-editor">
        <p class="directory-hint">{{ t('settings.devices.directoryHint') }}</p>
        <el-alert v-if="editingDeviceProtocolIncompatible || directoryStatusError" type="warning" :closable="false" class="directory-status-error">
          <template #title>{{ t(editingDeviceProtocolIncompatible ? 'settings.devices.protocolIncompatible' : 'settings.devices.directoryRefreshFailed') }}</template>
          <el-button text :loading="store.deviceStatusLoading" @click="refreshDeviceStatus({ force: true })">{{ t('common.retry') }}</el-button>
        </el-alert>
        <fieldset v-for="side in DIRECTORY_SIDES" :key="side" :disabled="editingDeviceProtocolIncompatible || savingDirectoryDevice === editingDevice.device_id" class="directory-choices">
          <legend>{{ t(`settings.devices.directoryChoiceGroup.${side}`) }}</legend>
          <p class="directory-section-description">{{ t(`settings.devices.directoryDescription.${side}`) }}</p>
          <div v-if="directoryDraft(editingDevice)[side].length" class="directory-custom-list">
            <div v-for="path in directoryDraft(editingDevice)[side]" :key="path" class="directory-custom-path">
              <el-icon class="directory-path-icon"><FolderOpened /></el-icon>
              <div class="directory-path-copy">
                <span v-if="DIRECTORY_NAMES.includes(path as DeviceDirectoryChoice)" :title="directoryLabel(path)">{{ directoryLabel(path) }}</span>
                <TailPath v-else :path="path" />
                <small v-if="directoryResolvedPath(editingDevice, path) !== path"><TailPath :path="directoryResolvedPath(editingDevice, path)" /></small>
              </div>
              <el-button text :icon="Delete" :disabled="savingDirectoryDevice === editingDevice.device_id" :aria-label="t('settings.devices.directoryRemove', { path })" @click="changeDirectory(editingDevice, path, side, false)" />
            </div>
          </div>
          <p v-else class="directory-empty">{{ t('settings.devices.directoryEmpty') }}</p>
          <el-button class="directory-add" :icon="Plus" :disabled="!editingDevice.enabled || savingDirectoryDevice === editingDevice.device_id" @click="pickDirectory(editingDevice, side)">{{ t('settings.devices.directoryPick') }}</el-button>
        </fieldset>
        <p v-if="directoryErrors[editingDevice.device_id]" role="alert" class="editor-error">{{ directoryErrors[editingDevice.device_id] }}</p>
      </section>
      <AgentEnvironmentDialog ref="environmentEditor" v-if="editingDevice && editingDevice.type !== 'ssh' && showDeviceDialog" v-show="deviceEditorTab === 'environment'" :model-value="showDeviceDialog" scope="device" inline hide-actions :device-id="editingDevice.device_id" :device-name="deviceDisplayName(editingDevice)" />
      </div>
      <template #footer>
        <div class="editor-footer">
          <div>
            <el-button :disabled="savingDevice" @click="cancelDeviceEditor">{{ t(deviceCreation?.stage === 'confirmed' ? 'settings.devices.done' : 'common.cancel') }}</el-button>
            <el-button v-if="isHttpsInstallWizard ? installWizardCanGoBack() : httpsInstallConfirmation && !deviceCreation" :disabled="savingDevice" @click="editHttpsInstallSettings">{{ t(isHttpsInstallWizard ? 'settings.devices.httpsInstall.back' : 'settings.devices.httpsInstall.editSettings') }}</el-button>
            <el-button v-if="deviceEditorTab === 'basic' && !editingDevice?.managed_by" type="primary" :loading="savingDevice" :disabled="deviceSaveDisabled" @click="saveDevice">{{ t(deviceSaveLabel) }}</el-button>
            <el-button v-if="deviceEditorTab === 'permissions' && editingDevice" type="primary" :loading="savingDirectoryDevice === editingDevice.device_id" :disabled="editingDeviceProtocolIncompatible || !!savingDirectoryDevice" @click="saveDirectories(editingDevice)">{{ t('settings.devices.directorySave') }}</el-button>
            <el-button v-if="deviceEditorTab === 'environment'" type="primary" :loading="environmentEditor?.saving" :disabled="!environmentEditor || environmentEditor.loading || environmentEditor.loadFailed" @click="environmentEditor?.save()">{{ t('common.save') }}</el-button>
          </div>
        </div>
      </template>
    </el-dialog>

    <el-dialog v-model="showDirectoryPicker" :title="t('settings.devices.directoryPickerTitle', { name: deviceDisplayName(store.managedDevices.find(device => device.device_id === directoryPicker?.deviceId), directoryPicker?.name ?? '') })" width="min(var(--size-205), calc(100vw - var(--size-8)))" append-to-body destroy-on-close @closed="directoryPicker = null">
      <FilePicker v-if="directoryPicker && showDirectoryPicker" :device-id="directoryPicker.deviceId" :select-dir="true" :switchable="false" :model-value="directoryPicker.startPath" @confirm="acceptDirectory" @cancel="showDirectoryPicker = false" />
    </el-dialog>

    <HttpsDeviceStartDialog v-if="installedRuntimeOperation" :device="installedRuntimeOperation.device" :action="installedRuntimeOperation.action" @close="closeInstalledRuntimeOperation" @completed="installedRuntimeOperationCompleted" />

    <!-- Test result dialog -->
    <el-dialog
      v-model="showTestDialog"
      :title="t('settings.devices.testDialogTitle')"
      width="var(--size-100)"
      align-center
      destroy-on-close
    >
      <div v-if="testResult" class="test-panel">
        <div class="test-status" :class="testResult.ok ? 'is-ok' : 'is-fail'">
          <div class="test-status-icon">
            <ChatIcon :name="testResult.ok ? 'check' : 'close'" />
          </div>
          <div class="test-status-copy">
            <div class="test-status-title">{{ testResult.ok ? t('settings.devices.testOk') : t('settings.devices.testFailed') }}</div>
            <div class="test-status-sub">
              {{ testResult.ok ? (testMetaLine || t('settings.devices.testResponded')) : (testResult.error || t('settings.devices.unknownError')) }}
            </div>
          </div>
        </div>

        <p v-if="testResult.ok && testSandboxNote" class="test-status-sub">{{ testSandboxNote }}</p>
        <div v-if="testResult.ok && testCapRows.length" class="test-section">
          <div class="test-section-label">{{ t('settings.devices.capabilities') }}</div>
          <div class="test-cap-list">
            <div v-for="cap in testCapRows" :key="cap.key" class="test-cap-row">
              <span class="test-cap-name">{{ cap.label }}</span>
              <span class="test-cap-value" :class="cap.value ? 'is-on' : 'is-off'">
                {{ cap.value ? t('settings.common.supported') : t('settings.common.unsupported') }}
              </span>
            </div>
          </div>
        </div>
      </div>
      <template #footer>
        <el-button @click="showTestDialog = false">{{ t('settings.devices.done') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
/** Product device management. The public device list never contains plaintext credentials. */

import { ref, shallowRef, computed, watch, useId, onMounted, onBeforeUnmount, inject } from "vue";
import { RouterLink, routerKey } from "vue-router";
import { ElMessage, ElMessageBox } from "element-plus/es/components/index.mjs";
import { Edit, Delete, Connection, MoreFilled, CopyDocument, RefreshRight, FolderOpened, Plus, ArrowRight, Setting, SwitchButton, Upload, VideoPause, VideoPlay, Engine } from "../../icons/element";
import { ApiError, devices as devicesApi, type DeviceShareConfiguration, type ManagedDevice, type HttpsDeviceHostCheckRequest, type HttpsDeviceHostCheckResult, type HttpsDeviceInstallResult, type HttpsDeviceRuntimeAction, type HttpsDeviceStartResult, type DeviceTestResult, type DeviceDirectoryChoice, type DeviceDirectoryPermissions } from "../../api";
import type { EngineConnectionDTO } from "../../../../contracts/engine-connections";
import { deviceErrorMessage, sshDeviceErrorMessage } from "../../utils/deviceErrorMessage";
import { engineDisplayName } from "../../utils/engineDisplay";
import { isProductDeviceType } from "../../utils/productDevice";
import { buildDevicePayload, buildHttpsDeviceHostCheck, defaultDeviceRoot, deviceFormFrom, deviceWriteRequest, isUnchangedLegacyHttpDevice, matchesDeviceCreation, matchesEngineChoice,
  sshHostAddress, validateDeviceForm, WS_ENDPOINT, type CreateDeviceType, type DeviceCreationWrite, type DeviceFormState, type EditableDeviceType } from "./deviceSettingsForm";
import { useAppStore } from "../../stores/app";
import { builtinEngine, engineDirectory, loadEngineDirectory } from "../../services/engineSelection";
import { devicesState, refreshDeviceStatus, getDevicePresence, devicePresenceLabelKey } from "../../caches/devices";
import { useLocale } from "../../composables/useLocale";
import { deviceDisplayName, deviceDisplayDescription } from "../../utils/deviceDisplay";
import ChatIcon from "../chat/ChatIcon.vue";
import DeviceTypeIcon from "../common/DeviceTypeIcon.vue";
import TailPath from "../common/TailPath.vue";
import FilePicker from "../common/FilePicker.vue";
import AgentEnvironmentDialog from "./AgentEnvironmentDialog.vue";
import DeviceShareIntake from "./DeviceShareIntake.vue";
import { captureDeviceShareSelection, connectionAddress, DeviceShareClipboardError, deviceShareImportErrorKey, engineShareRevision, isAuthorizedShareEngine, isShareableSavedDevice, matchesDeviceSource, shareSelectedEngineRevision, shareSelectionRevision, writeDeviceShare } from "./deviceShare";
import HttpsDeviceStartDialog from "./HttpsDeviceStartDialog.vue";
import { onUserScopeReset, userScopeOwner, userScopeVersion } from "../../utils/userScope";
import { protocolPairs, runtimePrimaryAction, runtimePrimaryLabelKey, type RuntimePrimaryAction } from "./runtimeCardAction";
import InstallSteps from "./InstallSteps.vue";
import WindowsSandboxAccount from "./WindowsSandboxAccount.vue";
import { installNeedsAccount, installStep, installStepActionKey, type InstallStep } from "./installWizard";

const { t } = useLocale();
const router = inject(routerKey, null);
const store = useAppStore();
const environmentEditor = ref<InstanceType<typeof AgentEnvironmentDialog> | null>(null);
const directoryStatusError = devicesState.deviceStatusError;
const DIRECTORY_NAMES: DeviceDirectoryChoice[] = ["desktop", "downloads", "documents"];
const DIRECTORY_SIDES = ["write", "deny"] as const;
const showDirectoryPicker = ref(false);
const directoryPicker = ref<{ deviceId: string; name: string; side: "write" | "deny"; startPath: string; scope: number } | null>(null);
const directoryDrafts = ref<Record<string, DeviceDirectoryPermissions>>(Object.create(null));
const directoryErrors = ref<Record<string, string>>(Object.create(null));
const savingDirectoryDevice = ref<string | null>(null);
const stopDirectoryScopeReset = onUserScopeReset(() => {
  showDeviceDialog.value = false;
  clearDeviceEditor();
  showDirectoryPicker.value = false;
  directoryPicker.value = null;
  directoryDrafts.value = Object.create(null);
  directoryErrors.value = Object.create(null);
  savingDirectoryDevice.value = null;
  refreshingRuntimeSettings.value = new Set();
});
onBeforeUnmount(() => { stopDirectoryScopeReset(); clearDeviceEditor(); });

function directoryDraft(row: ManagedDevice): DeviceDirectoryPermissions {
  return directoryDrafts.value[row.device_id] ?? row.directory_permissions ?? { write: [], deny: [] };
}
function copyDirectorySelection(value: DeviceDirectoryPermissions): DeviceDirectoryPermissions {
  return { write: [...value.write], deny: [...value.deny] };
}
function initializeDirectoryDraft(row: ManagedDevice): void {
  if (!directoryDrafts.value[row.device_id]) directoryDrafts.value[row.device_id] = copyDirectorySelection(directoryDraft(row));
}
function directoryLabel(value: string): string {
  return DIRECTORY_NAMES.includes(value as DeviceDirectoryChoice) ? t(`settings.devices.directory.${value}`) : value;
}
function directoryResolvedPath(row: ManagedDevice, value: string): string {
  const fact = store.deviceInfo[row.device_id]?.capabilities?.directories?.[value];
  return DIRECTORY_NAMES.includes(value as DeviceDirectoryChoice) && typeof fact === "string" ? fact : value;
}
function pickDirectory(row: ManagedDevice, side: "write" | "deny"): void {
  if (row.type === "ssh" || hasIncompatibleRuntime(row)) return;
  const startPath = store.deviceInfo[row.device_id]?.root_path || row.config?.root_path || "";
  directoryPicker.value = { deviceId: row.device_id, name: row.name, side, startPath, scope: userScopeVersion() };
  showDirectoryPicker.value = true;
}
function acceptDirectory(path: string, isDir: boolean): void {
  const request = directoryPicker.value;
  if (!request || !showDirectoryPicker.value || request.scope !== userScopeVersion() || !isDir) return;
  const row = store.managedDevices.find(device => device.device_id === request.deviceId);
  if (!row || hasIncompatibleRuntime(row)) return;
  changeDirectory(row, path, request.side, true);
  showDirectoryPicker.value = false;
}
function changeDirectory(row: ManagedDevice, name: string, side: "write" | "deny", checked: boolean): void {
  const value = copyDirectorySelection(directoryDraft(row));
  const resolved = directoryResolvedPath(row, name);
  // Existing named choices and a picker selection of the same folder are one permission, not two aliases.
  const matches = (item: string): boolean => directoryResolvedPath(row, item) === resolved;
  value[side] = value[side].filter(item => !matches(item));
  if (checked) {
    value[side].push(name);
    const other = side === "write" ? "deny" : "write";
    value[other] = value[other].filter(item => !matches(item));
  }
  directoryDrafts.value[row.device_id] = value;
}
async function saveDirectories(row: ManagedDevice): Promise<void> {
  if (savingDirectoryDevice.value || hasIncompatibleRuntime(row)) return;
  const version = userScopeVersion(), editorVersion = deviceEditorGeneration;
  savingDirectoryDevice.value = row.device_id;
  directoryErrors.value[row.device_id] = "";
  try {
    const result = await devicesApi.saveDirectoryPermissions(row.device_id, copyDirectorySelection(directoryDraft(row)));
    if (version !== userScopeVersion() || editorVersion !== deviceEditorGeneration) return;
    directoryDrafts.value[row.device_id] = result.directory_permissions;
    await store.loadManagedDevices();
    if (version === userScopeVersion() && editorVersion === deviceEditorGeneration) {
      ElMessage.success(t("settings.devices.directorySaved"));
    }
  } catch (err) {
    if (version === userScopeVersion() && editorVersion === deviceEditorGeneration) {
      directoryErrors.value[row.device_id] = err instanceof ApiError && err.code === "DEVICE_PROTOCOL_INCOMPATIBLE"
        ? t("settings.devices.protocolIncompatible") : err instanceof Error ? err.message : t("settings.devices.saveFailed");
    }
  } finally {
    if (version === userScopeVersion() && editorVersion === deviceEditorGeneration) savingDirectoryDevice.value = null;
  }
}
function deviceLocation(row: ManagedDevice): string {
  if (row.type === "ssh") return "";
  if (row.type === "ws") return row.ws?.engine_url ?? "";
  return row.base_url || row.config?.root_path || "";
}

function deviceLocationLabelKey(row: ManagedDevice): string {
  if (row.type === "local") return "settings.devices.dataDir";
  if (row.type === "ws") return "settings.devices.share.sourceEngine";
  return "settings.devices.connectionAddress";
}

/**
 * The Engine connection that issued a WebSocket device, when this account still holds it. Every other kind of
 * device is not issued by an Engine, so it has none.
 */
function deviceSourceEngine(row: ManagedDevice): Readonly<EngineConnectionDTO> | undefined {
  if (row.type !== "ws" || !row.ws) return undefined;
  const owner = userScopeOwner();
  // Matched by address and product among this account's active connections, of either kind: the embedded Engine
  // issues WebSocket devices too, and a device of its own must name it like any other.
  return engineDirectory.value?.items.value.find(item => item.owner_user_id === owner && item.state === "active" && matchesDeviceSource(item, row.ws!));
}

function deviceLocationEngine(row: ManagedDevice): string {
  const engine = deviceSourceEngine(row);
  return engine ? engineDisplayName(engine) : "";
}

function isInstalledHttpsDevice(row?: ManagedDevice | null): boolean {
  return row?.type === "http" && row.https_installed === true;
}

function isManualHttpsRuntime(row: ManagedDevice): boolean {
  return isInstalledHttpsDevice(row) && row.https_runtime_mode === "manual";
}

function httpsAutostartStatusKey(enabled?: boolean): string {
  if (enabled === true) return "settings.devices.httpsAutostart.enabled";
  if (enabled === false) return "settings.devices.httpsAutostart.disabled";
  return "settings.devices.httpsAutostart.unknown";
}

function hasIncompatibleRuntime(row: ManagedDevice): boolean {
  return store.deviceInfo[row.device_id]?.error_code === "DEVICE_PROTOCOL_INCOMPATIBLE";
}

function isSupportedDevice(row: ManagedDevice): row is ManagedDevice & { type: EditableDeviceType } {
  return row.type !== "ssh" && isProductDeviceType(row.type);
}

function isBuiltinLocal(row: ManagedDevice): boolean {
  return row.device_id === "local" && row.type === "local" && row.managed_by === "builtin";
}

const displayedDevices = computed(() => [...store.managedDevices].sort((a, b) => Number(isBuiltinLocal(b)) - Number(isBuiltinLocal(a))));
const onlineDeviceCount = computed(() => store.managedDevices.filter(isDeviceCardOnline).length);
function isHttpsDevice(baseUrl?: string): boolean {
  return /^https:\/\//i.test(baseUrl ?? "");
}

function deviceTypeLabel(type: ManagedDevice["type"], baseUrl?: string): string {
  switch (type) {
    case "local": return t("settings.devices.type.local");
    case "http": return t(isHttpsDevice(baseUrl) ? "settings.devices.type.remote" : "settings.devices.type.legacyHttp");
    case "ssh": return t("settings.devices.type.ssh");
    case "ws": return t("settings.devices.type.ws");
    default: return t("settings.devices.type.unsupported", { type });
  }
}

// Refresh device online state when the settings page opens (10s TTL debounce)
onMounted(() => {
  store.refreshDeviceStatus({ force: true });
});

/** Ids whose device enable switch is toggling (drives the switch loading state). */
const togglingDevices = ref<Set<string>>(new Set());

function isEngineProbedDevice(row: ManagedDevice): boolean {
  return row.type === "ws" || (row.type === "http" && isHttpsDevice(row.base_url));
}

function canManageManualRuntime(row: ManagedDevice): boolean {
  return isManualHttpsRuntime(row) && !!row.ssh_management && row.enabled && !row.managed_by && store.sshDevicesAvailable;
}

/** The one action this card offers up front, or none. See `runtimeCardAction.ts` for the rule. */
function primaryRuntimeAction(row: ManagedDevice): RuntimePrimaryAction | undefined {
  return runtimePrimaryAction({
    manageable: canManageManualRuntime(row),
    online: store.deviceInfo[row.device_id]?.online === true,
    reportedProtocolVersion: deviceProtocolVersion(row),
    recordedProtocolVersion: row.https_runtime_protocol_version,
    requiredProtocolVersion: store.requiredProtocolVersion,
    incompatible: hasIncompatibleRuntime(row),
  });
}
/**
 * The protocol version the DEVICE reported in the last probe, when it is a whole number. Read, not inferred:
 * the status item carries it verbatim from the device's own handshake, and nothing on this side works it out
 * from a package, a date or an error. Absent when the device did not answer, did not pair, or is a kind the
 * product reads without asking the device protocol.
 */
function deviceProtocolVersion(row: ManagedDevice): number | undefined {
  const reported = store.deviceInfo[row.device_id]?.capabilities?.protocol_version;
  return typeof reported === "number" && Number.isInteger(reported) && reported >= 1 ? reported : undefined;
}
/** The one protocol line a card shows: the version the device reports, and the one this build requires beside it when they differ. */
function deviceProtocolLabelKey(row: ManagedDevice): string | undefined {
  const reported = deviceProtocolVersion(row);
  // Only a version the device itself stated is shown, and only beside a required version the server stated:
  // nothing is displayed for a device that did not say, and nothing is called "needs an update" against a
  // number this side made up.
  const required = store.requiredProtocolVersion;
  if (reported === undefined || required === undefined) return undefined;
  return protocolPairs(required, reported) === false ? "settings.devices.protocol.needsUpdate" : "settings.devices.protocol.current";
}
function deviceProtocolLabel(row: ManagedDevice, key: string): string {
  const reported = deviceProtocolVersion(row);
  const required = store.requiredProtocolVersion;
  return reported === undefined || required === undefined ? "" : t(key, { version: reported, required });
}
function primaryActionLabelKey(row: ManagedDevice): string {
  return runtimePrimaryLabelKey(primaryRuntimeAction(row) ?? "start");
}
/** The dialog is open for this card's primary action, so its button shows progress instead of a second click. */
const runtimeActionPendingIds = ref(new Set<string>());
function runtimeActionPending(row: ManagedDevice): boolean {
  return runtimeActionPendingIds.value.has(row.id);
}
function runPrimaryRuntimeAction(row: ManagedDevice): void {
  const action = primaryRuntimeAction(row);
  if (!action || runtimeActionsDisabled(row)) return;
  // The card's one primary action names the operation it opens: "stop" must reach the dialog as stop, or its
  // host check and submit would be judged as a plain start against a Runtime that is running. "start" is the
  // dialog's own default operation, so it opens without an explicit action.
  openInstalledRuntimeOperation(row, action === "start" ? undefined : action);
}
function runtimeActionsDisabled(row: ManagedDevice): boolean {
  return refreshingRuntimeSettings.value.has(row.id);
}

/**
 * A WebSocket device this account has no Engine to answer for it: the Engine that issued it is gone, so nothing
 * can reach it and no state of it can be known. The card then says whose device it is and how to fix that.
 *
 * This is a fact the server reports, not one the page works out: the status read names the view for every device
 * and the server answers each from the Engine that issued it, so a WebSocket device of a remote Engine has a real
 * online state here. Only when the server says the named Engine is not the device's does this hold.
 */
function deviceNeedsSourceEngine(row: ManagedDevice): boolean {
  return row.type === "ws" && store.deviceInfo[row.device_id]?.error_code === "WS_DEVICE_ENGINE_MISMATCH";
}

function isDeviceCardOnline(row: ManagedDevice): boolean {
  if (!row.enabled || row.type === "ssh" || hasIncompatibleRuntime(row) || deviceNeedsSourceEngine(row)) return false;
  if (isInstalledHttpsDevice(row) && directoryStatusError.value) return false;
  const presence = getDevicePresence(row.device_id);
  return presence === "online" || (presence === "enabled" && !isEngineProbedDevice(row));
}

function deviceCardPresenceLabel(row: ManagedDevice): string {
  if (row.type === "ssh") return t("settings.devices.type.unsupported", { type: "SSH" });
  if (!row.enabled) return t("settings.common.disabled");
  if (deviceNeedsSourceEngine(row)) {
    const name = deviceLocationEngine(row);
    return name ? t("settings.devices.ws.belongsToEngine", { name }) : t("settings.devices.status.unknown");
  }
  return t(deviceCardPresenceLabelKey(row));
}
function deviceCardPresenceLabelKey(row: ManagedDevice): string {
  const presence = getDevicePresence(row.device_id);
  const code = store.deviceInfo[row.device_id]?.error_code;
  if (hasIncompatibleRuntime(row)) return "settings.devices.status.protocolIncompatible";
  if (isEngineProbedDevice(row)) {
    if (code === "ENGINE_CONTEXT_REQUIRED" || presence === "enabled") return "settings.devices.status.unknown";
    if (code === "ENGINE_UNREACHABLE") return "settings.devices.status.unreachable";
    if (code === "ENGINE_RESOURCE_SHARING_REQUIRED") return "settings.devices.ws.sharingRequired";
  }
  if (isInstalledHttpsDevice(row)) {
    if (directoryStatusError.value) return "settings.devices.status.error";
    if (presence === "online") return "settings.devices.https.installedAvailable";
    if (presence === "offline") return isManualHttpsRuntime(row) ? "settings.devices.https.manualUnreachable" : "settings.devices.https.installedUnavailable";
  }
  return devicePresenceLabelKey(row.device_id);
}

function selectDeviceTestEngineMessage(type: string): string {
  return t(type === "ws" ? "settings.devices.ws.selectEngine" : "settings.devices.https.testSelectEngine");
}

function scopedDeviceErrorMessage(type: string, code?: string): string {
  switch (code) {
    case "ENGINE_CONTEXT_REQUIRED": return selectDeviceTestEngineMessage(type);
    case "WS_DEVICE_ENGINE_MISMATCH": return t("settings.devices.ws.selectEngine");
    case "WS_DEVICE_UNREACHABLE": return t("settings.devices.ws.unreachable");
    case "HTTPS_DEVICE_UNREACHABLE": return t("settings.devices.https.unreachable");
    case "DEVICE_PROTOCOL_INCOMPATIBLE": return t("settings.devices.protocolIncompatible");
    case "SSH_DEVICE_ARTIFACT_INCOMPATIBLE": return t("settings.devices.https.artifactIncompatible");
    case "DEVICE_TLS_VERIFICATION_FAILED": return t("settings.devices.https.tlsFailed");
    case "DEVICE_TOKEN_REQUIRED": return t("settings.devices.https.errTokenRequired");
    case "ENGINE_UNREACHABLE": return t("settings.devices.status.unreachable");
    case "WS_DEVICE_CHANGED": return t("settings.devices.ssh.changed");
    case "ENGINE_RESOURCE_SHARING_REQUIRED": return t("settings.devices.ws.sharingRequired");
    default: return "";
  }
}

function deviceStatusError(row: ManagedDevice): string {
  if (deviceNeedsSourceEngine(row)) return t("settings.devices.ws.selectEngine");
  const info = store.deviceInfo[row.device_id];
  if (hasIncompatibleRuntime(row)) return t("settings.devices.protocolIncompatible");
  if (isInstalledHttpsDevice(row)) {
    if (directoryStatusError.value) return t("settings.devices.status.error");
    if (info?.error_code === "HTTPS_DEVICE_UNREACHABLE") return t("settings.devices.https.installedUnreachable");
  }
  if (!info) return "";
  if (isEngineProbedDevice(row)) {
    return scopedDeviceErrorMessage(row.type, info.error_code) || (info.error_code || info.error ? t("settings.devices.status.error") : "");
  }
  if (info.local_capability && "error_code" in info.local_capability) return info.local_capability.error_code;
  return sshDeviceErrorMessage(info.error_code) || (typeof info.error === "string" ? info.error : "");
}

function handleDeviceMenuCommand(row: ManagedDevice, command: unknown): void {
  if (!currentDeviceRow(row)) return;
  if (command !== "copy") stopDeviceShareCopy();
  switch (command) {
    case "copy": void copyDeviceShare(row); break;
    case "edit": openEditDevice(row); break;
    case "uninstall-runtime": openInstalledRuntimeOperation(row, "uninstall"); break;
    case "delete": if (!row.managed_by) void deleteDevice(row); break;
    case "toggle-enabled": if (!row.managed_by && isSupportedDevice(row)) void toggleDevice(row, !row.enabled); break;
    case "recheck": if (isInstalledHttpsDevice(row) && row.enabled) void refreshDeviceStatus({ force: true }); break;
    case "start-runtime": if (canManageManualRuntime(row)) openInstalledRuntimeOperation(row); break;
    case "stop": openInstalledRuntimeOperation(row, "stop"); break;
    case "engine-settings": void router?.push({ name: "settings-engines" }); break;
    case "test": void testDevice(row); break;
  }
}

function currentDeviceRow(snapshot: ManagedDevice): ManagedDevice | undefined {
  const row = store.managedDevices.find(item => item.id === snapshot.id);
  if (row?.device_id === snapshot.device_id && row.type === snapshot.type && row.updated_at === snapshot.updated_at) return row;
}

function canCopyDeviceShare(row: ManagedDevice): boolean {
  return isShareableSavedDevice(row);
}

const copyingDevice = shallowRef<{ controller: AbortController; current: () => boolean } | null>(null);
function stopDeviceShareCopy(): void {
  copyingDevice.value?.controller.abort();
  copyingDevice.value = null;
}
watch(() => copyingDevice.value && !copyingDevice.value.current(), invalid => { if (invalid) stopDeviceShareCopy(); }, { flush: "sync" });

async function copyDeviceShare(row: ManagedDevice): Promise<void> {
  if (copyingDevice.value || showDeviceDialog.value || !canCopyDeviceShare(row)) return;
  const selectionCurrent = captureDeviceShareSelection(), editor = deviceEditorGeneration;
  const controller = new AbortController();
  const current = () => {
    const activeRow = currentDeviceRow(row);
    return !controller.signal.aborted && selectionCurrent() && editor === deviceEditorGeneration && !showDeviceDialog.value
      && !!activeRow && canCopyDeviceShare(activeRow);
  };
  const operation = { controller, current };
  copyingDevice.value = operation;
  try {
    await writeDeviceShare(() => devicesApi.exportShare({ id: row.id, expected_updated_at: row.updated_at }, controller.signal), current);
    if (current()) ElMessage.success(t("settings.devices.share.copied"));
  } catch (error) {
    if (!current()) return;
    const code = error instanceof ApiError ? error.code : undefined;
    const key = error instanceof DeviceShareClipboardError ? "settings.devices.share.clipboardWriteFailed"
      : code === "DEVICE_SHARE_LOCAL_ONLY" ? "settings.devices.share.localOnly"
        : code === "DEVICE_SETTINGS_CHANGED" || code === "DEVICE_NOT_FOUND" ? "settings.devices.share.deviceChanged"
          : code === "ENGINE_DEVICE_NOT_SELECTED" || code === "ENGINE_DEVICE_NOT_READY" ? "settings.devices.share.localNotReady"
            : "settings.devices.share.copyFailed";
    ElMessage.error(t(key));
  } finally {
    if (copyingDevice.value === operation) stopDeviceShareCopy();
  }
}

type RuntimeAction = Extract<HttpsDeviceRuntimeAction, "stop" | "upgrade">;
/** An uninstall is a card-menu action, not a runtime action: it removes the installation itself. */
type CardOperation = RuntimeAction | "uninstall";
const installedRuntimeOperation = shallowRef<{ device: ManagedDevice; action?: CardOperation } | null>(null);
const refreshingRuntimeSettings = ref(new Set<string>());

function openInstalledRuntimeOperation(snapshot: ManagedDevice, action?: CardOperation): void {
  const row = currentDeviceRow(snapshot);
  if (!row || installedRuntimeOperation.value || !canManageManualRuntime(row) || runtimeActionsDisabled(row)) return;
  runtimeActionPendingIds.value.add(row.id);
  installedRuntimeOperation.value = { device: row, action };
}
function closeInstalledRuntimeOperation(): void {
  const operation = installedRuntimeOperation.value;
  installedRuntimeOperation.value = null;
  if (operation) runtimeActionPendingIds.value.delete(operation.device.id);
}

async function installedRuntimeOperationCompleted(result: HttpsDeviceStartResult): Promise<void> {
  const operation = installedRuntimeOperation.value;
  closeInstalledRuntimeOperation();
  if (!operation) return;
  const { device } = operation;
  const owner = userScopeVersion();
  // Upgrading can also change the saved package identity used by subsequent operations.
  if ("updated" in result) {
    const refreshing = refreshingRuntimeSettings.value;
    refreshing.add(device.id);
    try {
      await store.loadManagedDevices();
    } catch {
      if (owner !== userScopeVersion()) return;
      ElMessage.error(t("settings.devices.httpsStart.refreshFailed"));
    } finally {
      refreshing.delete(device.id);
    }
  }
  if (owner !== userScopeVersion()) return;
  if ("uninstalled" in result) ElMessage.success(t("settings.devices.httpsUninstall.done"));
  else if ("updated" in result) ElMessage.success(t(result.running ? "settings.devices.httpsUpgrade.completed" : "settings.devices.httpsUpgrade.completedStopped"));
  else if ("started" in result) ElMessage.success(t("settings.devices.httpsStart.started"));
  await refreshDeviceStatus({ force: true, afterPending: true });
}

async function toggleDevice(row: ManagedDevice, v: boolean) {
  if (togglingDevices.value.has(row.id)) return;
  const owner = userScopeVersion();
  togglingDevices.value.add(row.id);
  try {
    // Enabling/disabling goes through update, sending only id + enabled.
    await devicesApi.update({ id: row.id, enabled: v });
    if (owner !== userScopeVersion()) return;
    await store.loadManagedDevices();
    if (isInstalledHttpsDevice(row) && owner === userScopeVersion()) {
      await refreshDeviceStatus({ force: true, afterPending: true });
    }
  } catch (err) {
    if (owner === userScopeVersion()) ElMessage.error(err instanceof Error ? err.message : t("settings.common.toggleFailed"));
  } finally {
    if (owner === userScopeVersion()) togglingDevices.value.delete(row.id);
  }
}

/** Device dialog. */
const showDeviceDialog = ref(false);
const sharePopoverOpen = ref(false);
let pasteSelectionCurrent: (() => boolean) | undefined;
const deviceCreatePanel = useId();
const deviceCreateTabs = [
  { type: "http", label: "settings.devices.https.manualOption" },
  { type: "ws", label: "settings.devices.type.ws" },
  { type: "https-install", label: "settings.devices.httpsInstall.option" },
] as const;
const editingDevice = ref<ManagedDevice | null>(null);
const editingDeviceProtocolIncompatible = computed(() => !!editingDevice.value && hasIncompatibleRuntime(editingDevice.value));
watch(editingDeviceProtocolIncompatible, incompatible => {
  if (incompatible) showDirectoryPicker.value = false;
});
const deviceEditorTab = ref("basic");
let deviceEditorGeneration = 0;

function clearDeviceCredentials(): void {
  deviceForm.value.device_token = "";
  httpsInstallPassword.value = "";
}

function clearHttpsInstallConfirmation(): void {
  httpsInstallConfirmation.value = null;
  httpsInstallPassword.value = "";
  rootAccountSetup.value = null;
}

function clearHttpsInstall(): void {
  httpsInstallDraft.value = null;
  clearHttpsInstallConfirmation();
  // Which account the host created belongs to one dialog session; the next one starts clean.
  createdRuntimeAccount.value = null;
  switchingToCreatedAccount.value = false;
}

function closeDeviceEditor(): void {
  clearHttpsInstall();
  clearPastedDevice();
  clearDeviceCredentials();
}

function beforeDeviceEditorClose(done: () => void): void {
  if (savingDevice.value) return;
  closeDeviceEditor();
  done();
}

function cancelDeviceEditor(): void {
  if (savingDevice.value) return;
  closeDeviceEditor();
  showDeviceDialog.value = false;
}

function clearDeviceEditor(): void {
  resetWsCheck();
  deviceEditorGeneration++;
  clearPastedDevice();
  clearDeviceCredentials();
  clearHttpsInstall();
  editingDevice.value = null;
  deviceCreation.value = null;
  advancedOpen.value = false;
  httpsCredentialError.value = "";
  savingDevice.value = false;
  showRootRiskConfirm.value = false;
  rootRiskAccepted.value = false;
  savingDirectoryDevice.value = null;
  directoryDrafts.value = Object.create(null);
  directoryErrors.value = Object.create(null);
  showDirectoryPicker.value = false;
  directoryPicker.value = null;
}
const editingId = ref<string | null>(null);
const deviceForm = ref(deviceFormFrom());
const advancedOpen = ref(false);
const advancedErrorKeys = new Set([
  "settings.devices.ssh.errPort", "settings.devices.httpsInstall.errPort", "settings.devices.errRootPath",
  "settings.devices.ssh.errRootPath", "settings.devices.errAbsoluteRootPath",
]);
const unchangedLegacyHttp = computed(() => isUnchangedLegacyHttpDevice(deviceForm.value, editingDevice.value));
const deviceFormError = ref("");
const httpsCredentialError = ref("");
const savingDevice = ref(false);
type ConfirmedDeviceCreation = { stage: "confirmed"; type: "http" | "ws"; id: string; device_id: string; created?: boolean };
type DeviceCreation =
  | { stage: "unconfirmed" | "reconcile"; payload: DeviceCreationWrite; suppliedCredential: boolean }
  | ConfirmedDeviceCreation;
class DeviceCreationError extends Error {}
const deviceCreation = shallowRef<DeviceCreation | null>(null);

const pastedDevice = shallowRef<{
  runtimeDeviceId?: string;
  selectionCurrent: () => boolean;
  engineRevision: string;
} | null>(null);
const shareAttempt = shallowRef<{ requestId: string; engineRevision: string } | null>(null);
const shareRetryNeeded = ref(false);
let shareImportController: AbortController | undefined;
const pastedTokenMissing = computed(() => !!pastedDevice.value && !deviceForm.value.device_token.trim());
const shareTargetAddress = computed(() => {
  const form = deviceForm.value;
  const address = form.type === "http" ? form.base_url : form.type === "ws" ? form.ws.engine_url : "";
  return connectionAddress(address) ?? address.trim();
});
const shareTargetTrust = computed(() => {
  const form = deviceForm.value;
  if (form.type === "http") return form.tls_ca_pem.replace(/\r\n/g, "\n").trim();
  if (form.type === "ws") return JSON.stringify([form.ws.product_id.trim(), form.ws.endpoint.trim()]);
  return "";
});
/**
 * The Engines a new WebSocket device can belong to: this account's active, authorized connections. A WS device's
 * address and product are the Engine's own, so choosing the Engine is how they are supplied.
 */
const wsEngineChoices = computed(() => (engineDirectory.value?.items.value ?? [])
  .filter(engine => engine.owner_user_id === userScopeOwner() && engine.state === "active" && isAuthorizedShareEngine(engine)));
/** The chosen Engine's connection id. The form keeps the Engine's address and product in `ws`, as stored. */
const wsEngineId = computed({
  get: () => wsEngineChoices.value.find(matchesEngineChoice(deviceForm.value.type === "ws" ? deviceForm.value.ws : { engine_url: "", product_id: "" }))?.connection_id ?? "",
  set: (id: string) => {
    const engine = wsEngineChoices.value.find(item => item.connection_id === id);
    if (!engine || deviceForm.value.type !== "ws") return;
    // Choosing an Engine fills in its address and product. The endpoint and token stay: they are the device's own.
    deviceForm.value.ws = { ...deviceForm.value.ws, engine_url: engine.endpoint, product_id: engine.product_id };
  },
});
const wsEngineName = computed(() => {
  const form = deviceForm.value;
  if (form.type !== "ws") return "";
  return engineDisplayName(wsEngineChoices.value.find(matchesEngineChoice(form.ws)), form.ws.engine_url);
});

/**
 * What the chosen Engine said about this endpoint and token. It is a fact with a short life: any change to the
 * three inputs it depends on clears it, so a stale "connected" can never be shown over edited settings.
 */
const wsCheck = ref<{ state: "idle" | "checking" | "ok" | "failed"; message: string; detail: Record<string, string> }>(
  { state: "idle", message: "", detail: {} });
let wsCheckTimer: ReturnType<typeof setTimeout> | undefined;
let wsCheckGeneration = 0;
/** The three inputs the check depends on, as one comparable value. */
const wsCheckInputs = computed(() => {
  const form = deviceForm.value;
  return form.type === "ws" ? JSON.stringify([wsEngineId.value, form.ws.endpoint.trim(), form.device_token]) : "";
});
function resetWsCheck(): void {
  clearTimeout(wsCheckTimer);
  wsCheckGeneration++;
  wsCheck.value = { state: "idle", message: "", detail: {} };
}
watch(wsCheckInputs, () => {
  clearTimeout(wsCheckTimer);
  wsCheckGeneration++;
  wsCheck.value = { state: "idle", message: "", detail: {} };
  const form = deviceForm.value;
  // Only a complete, well-formed set of inputs is worth asking the Engine about. A device being edited is
  // checked the same way: a changed endpoint or token is found out right then, not after saving. Leaving the
  // token blank keeps the saved one, which is not on hand to check with, and a device issued by an Engine this
  // catalogue has no connection for has no Engine to ask.
  if (form.type !== "ws" || !wsEngineId.value || !WS_ENDPOINT.test(form.ws.endpoint.trim()) || !form.device_token.trim()) return;
  // Wait for a pause in typing rather than asking on every keystroke.
  wsCheckTimer = setTimeout(() => void runWsCheck(), 600);
});
async function runWsCheck(): Promise<void> {
  const form = deviceForm.value, engineId = wsEngineId.value;
  if (form.type !== "ws" || !engineId) return;
  const generation = ++wsCheckGeneration, owner = userScopeVersion();
  wsCheck.value = { state: "checking", message: "", detail: {} };
  try {
    const result = await devicesApi.checkWsDevice({ connection_id: engineId, device_endpoint: form.ws.endpoint.trim(),
      device_token: form.device_token, root_path: form.root_path.trim() });
    if (generation !== wsCheckGeneration || owner !== userScopeVersion()) return;
    if (result?.ok !== true) { wsCheck.value = { state: "failed", message: wsCheckFailureMessage(result), detail: {} }; return; }
    const info = result.system_info ?? {};
    wsCheck.value = { state: "ok", message: "", detail: { system: [info.os, info.arch].filter(Boolean).join(" · "), hostname: info.hostname ?? "" } };
  } catch (cause) {
    if (generation !== wsCheckGeneration || owner !== userScopeVersion()) return;
    wsCheck.value = { state: "failed", message: wsCheckFailureMessage(cause instanceof ApiError ? cause : undefined), detail: {} };
  }
}
const wsCheckDetail = computed(() => {
  const { system, hostname } = wsCheck.value.detail;
  const joined = [hostname, system].filter(Boolean).join(" · ");
  return { system, hostname, summary: joined ? ` (${joined})` : "" };
});
function wsCheckFailureMessage(result: { code?: string } | undefined): string {
  switch (result?.code) {
    case "ENGINE_UNREACHABLE": return t("settings.devices.status.unreachable");
    case "ENGINE_AUTHENTICATION_FAILED": return t("settings.devices.ws.engineAuthFailed");
    case "ENGINE_RESOURCE_SHARING_REQUIRED": return t("settings.devices.ws.sharingRequired");
    case "ENGINE_CONTEXT_REQUIRED": return t("settings.devices.ws.selectEngine");
    case "WS_DEVICE_UNREACHABLE": return t("settings.devices.ws.checkUnreachable");
    default: return t("settings.devices.ws.checkFailed");
  }
}
onBeforeUnmount(() => clearTimeout(wsCheckTimer));

const importSources = computed(() => {
  const form = deviceForm.value;
  if (form.type !== "ws") return [];
  const source = { engine_url: form.ws.engine_url, product_id: form.ws.product_id.trim() };
  return engineDirectory.value?.items.value.filter(engine => engine.kind === "manual_remote"
    && isAuthorizedShareEngine(engine) && matchesDeviceSource(engine, source)) ?? [];
});
const importEngine = computed(() => {
  if (deviceForm.value.type === "ws") return importSources.value.length === 1 ? importSources.value[0] : null;
  return isAuthorizedShareEngine(builtinEngine.value) ? builtinEngine.value : null;
});
const importEngineGuidance = computed(() => {
  if (engineDirectory.value?.status.value === "loading") return "settings.devices.share.loadingEngines";
  if (importSources.value.length > 1) return "settings.devices.share.ambiguousSource";
  return deviceForm.value.type === "ws" ? "settings.devices.share.missingSource" : "settings.devices.share.selectEngine";
});

function resetShareAttempt(): void {
  shareImportController?.abort();
  shareImportController = undefined;
  shareAttempt.value = null;
  shareRetryNeeded.value = false;
}

function clearPastedDevice(): void {
  sharePopoverOpen.value = false;
  const hadPastedDevice = !!pastedDevice.value;
  pastedDevice.value = null;
  if (hadPastedDevice) clearDeviceCredentials();
  resetShareAttempt();
}

watch(sharePopoverOpen, visible => {
  pasteSelectionCurrent = visible ? captureDeviceShareSelection() : undefined;
}, { flush: "sync" });
watch([engineDirectory, shareSelectionRevision, shareSelectedEngineRevision, () => engineDirectory.value?.items.value], () => {
  const draft = pastedDevice.value;
  const engineRevision = engineShareRevision(importEngine.value);
  const draftIsStale = draft && (!draft.selectionCurrent() || (!!draft.engineRevision && draft.engineRevision !== engineRevision));
  const popoverIsStale = pasteSelectionCurrent && !pasteSelectionCurrent();
  if (!draftIsStale && draft && !draft.engineRevision && engineRevision) {
    // Bind the source the first time it resolves, including after the engine directory loads.
    pastedDevice.value = { ...draft, engineRevision };
  }
  if (!draftIsStale && !popoverIsStale) return;
  if (draftIsStale) {
    const type = deviceForm.value.type;
    clearPastedDevice();
    deviceForm.value = { ...deviceFormFrom(), type };
  } else {
    sharePopoverOpen.value = false;
  }
  if (showDeviceDialog.value) deviceFormError.value = t("settings.devices.share.contextChanged");
}, { flush: "sync" });
watch([shareTargetAddress, shareTargetTrust], ([address], [previousAddress]) => {
  const draft = pastedDevice.value;
  if (!draft) return;
  // Never reuse a pasted credential for an edited endpoint or trust configuration.
  pastedDevice.value = {
    ...draft,
    runtimeDeviceId: address === previousAddress ? draft.runtimeDeviceId : undefined,
    engineRevision: engineShareRevision(importEngine.value),
  };
  clearDeviceCredentials();
  resetShareAttempt();
}, { flush: "sync" });
watch(deviceForm, () => {
  if (!pastedDevice.value || savingDevice.value) return;
  resetShareAttempt();
  deviceFormError.value = "";
}, { deep: true, flush: "sync" });

type HttpsInstallDraft = {
  input: HttpsDeviceHostCheckRequest;
  engine: Readonly<EngineConnectionDTO>;
  directory: NonNullable<typeof engineDirectory.value>;
  ownerVersion: number;
};
const httpsInstallDraft = shallowRef<HttpsInstallDraft | null>(null);
const httpsInstallConfirmation = shallowRef<HttpsDeviceHostCheckResult | null>(null);
const httpsInstallPassword = ref("");
/** Checked by default: one password should carry a whole install, start, stop and upgrade session. */
const httpsInstallRememberPassword = ref(true);
/** Set once the host has refused the checked account for being root: the next submit creates a dedicated account. */
const rootAccountSetup = ref<{ username: string; password: string } | null>(null);
/** Whether the root risk warning is on screen. It is the only gate between a root install and its refusal. */
const showRootRiskConfirm = ref(false);
/** Whether the user has accepted the root risk in this dialog session. Reset when the dialog closes. */
const rootRiskAccepted = ref(false);
/**
 * An account the host confirmed it created for this installation. It is a fact to report, not a guess: it is set
 * only from the creation receipt, and it is what lets a later failure say the account was kept.
 */
const createdRuntimeAccount = ref<string | null>(null);
/** True while the host is being checked again for the account that was just created. */
const switchingToCreatedAccount = ref(false);
const runtimeAccountName = /^[a-z_][a-z0-9_-]{0,31}$/;
/** A root password is used once to create the account and is never kept. */
const sshPasswordCanBeRemembered = computed(() => deviceForm.value.type === "https-install" && deviceForm.value.username.trim() !== "root");
const httpsInstallAddress = computed(() => {
  const draft = httpsInstallDraft.value, confirmation = httpsInstallConfirmation.value;
  return draft && confirmation
    ? new URL(`https://${sshHostAddress(confirmation.host, draft.input.https_port)}`).origin : "";
});
const installEngine = computed(() => {
  const engine = builtinEngine.value;
  return engine?.owner_user_id === userScopeOwner() && engine.state === "active" && engine.credential_configured ? engine : null;
});

function sameInstallEngine(draft: HttpsInstallDraft): boolean {
  const engine = installEngine.value;
  const captured = draft.engine;
  return !!engine && draft.ownerVersion === userScopeVersion() && engineDirectory.value === draft.directory
    && engine.connection_id === captured.connection_id && engine.product_id === captured.product_id
    && engine.connection_revision === captured.connection_revision && engine.product_auth_version === captured.product_auth_version
    && engine.product_key_version === captured.product_key_version && engine.endpoint === captured.endpoint
    && engine.configuration_sharing_allowed === captured.configuration_sharing_allowed;
}

watch([installEngine, engineDirectory], () => {
  const draft = httpsInstallDraft.value;
  if (!draft || sameInstallEngine(draft)) return;
  clearHttpsInstall();
  savingDevice.value = false;
  if (showDeviceDialog.value) {
    deviceFormError.value = t(deviceCreation.value?.stage === "confirmed"
      ? "settings.devices.createdRefreshFailed" : "settings.devices.httpsInstall.engineChanged");
  }
}, { flush: "sync" });

const deviceSaveLabel = computed(() => {
  if (deviceCreation.value?.stage === "confirmed") return "settings.devices.refreshList";
  if (deviceCreation.value || shareRetryNeeded.value) return "common.retry";
  if (isHttpsInstallWizard.value) return installStepActionKey(installWizardStep.value);
  return editingId.value !== null ? "settings.devices.saveChanges" : "settings.create.devices";
});
const deviceSaveDisabled = computed(() => sharePopoverOpen.value || pastedTokenMissing.value
  || (!!pastedDevice.value && !importEngine.value)
  || (deviceForm.value.type === "https-install" && !deviceCreation.value
    && (!installEngine.value || (!!httpsInstallConfirmation.value && deviceInstallStepDisabled.value))));

const isHttpsInstallWizard = computed(() => deviceForm.value.type === "https-install" && editingId.value === null && !deviceCreation.value);
/** Which wizard step the dialog is on. Derived from facts; see `installWizard.ts`. */
const installWizardStep = computed<InstallStep>(() => installStep({
  hostChecked: httpsInstallConfirmation.value !== null,
  rootRefused: rootAccountSetup.value !== null,
  installed: deviceCreation.value?.stage === "confirmed",
  switchingToCreatedAccount: switchingToCreatedAccount.value,
}));
/** From the moment the host refuses root the installation has an account step, and it keeps that step as
 * completed after the account exists. */
const installWizardWithAccount = computed(() => installNeedsAccount({
  rootRefused: rootAccountSetup.value !== null, accountCreated: createdRuntimeAccount.value !== null,
}));
/** The one-line description of the kind of device being added. It is shown in the dialog's fixed head. */
const deviceKindIntroKey = computed(() => {
  switch (deviceForm.value.type) {
    case "https-install": return "settings.devices.httpsInstall.optionHint";
    case "ws": return "settings.devices.ws.optionHint";
    default: return "settings.devices.remoteHint";
  }
});

/** What the current install step still needs before it can be submitted. */
const deviceInstallStepDisabled = computed(() => {
  const setup = rootAccountSetup.value;
  if (setup) {
    return !runtimeAccountName.test(setup.username.trim()) || !setup.password || !httpsInstallPassword.value;
  }
  // A remembered password stands in for a typed one.
  return !httpsInstallConfirmation.value?.password_remembered && !httpsInstallPassword.value;
});

function openCreateDevice(): void {
  if (showDeviceDialog.value || savingDevice.value) return;
  clearDeviceEditor();
  deviceEditorTab.value = "basic";
  deviceFormError.value = "";
  editingId.value = null;
  deviceForm.value = deviceFormFrom();
  if (!engineDirectory.value && userScopeOwner()) void loadEngineDirectory().catch(() => undefined);
  showDeviceDialog.value = true;
}

function fillSharedDevice(configuration: DeviceShareConfiguration): void {
  if (!showDeviceDialog.value || !sharePopoverOpen.value || editingId.value !== null || savingDevice.value
    || deviceCreation.value || !pasteSelectionCurrent?.()) return;
  // Applying a document fills the form. The user submits the resulting settings separately.
  setCreateDeviceType(configuration.type);
  clearPastedDevice();
  const form = deviceFormFrom();
  form.name = configuration.name;
  form.description = deviceForm.value.description;
  form.root_path = configuration.root_path;
  form.device_token = configuration.device_token;
  if (configuration.type === "http") {
    form.base_url = configuration.base_url;
    form.tls_ca_pem = configuration.tls_ca_pem ?? "";
    deviceForm.value = form;
  } else {
    deviceForm.value = { ...form, type: "ws", ws: { ...configuration.ws } };
  }
  deviceFormError.value = "";
  httpsCredentialError.value = "";
  pastedDevice.value = {
    selectionCurrent: captureDeviceShareSelection(),
    runtimeDeviceId: configuration.type === "http" ? configuration.runtime_device_id : undefined,
    engineRevision: engineShareRevision(importEngine.value),
  };
}

function onCreateDeviceTabKey(event: KeyboardEvent, type: CreateDeviceType): void {
  const index = deviceCreateTabs.findIndex(tab => tab.type === type);
  const count = deviceCreateTabs.length;
  let next: number;
  switch (event.key) {
    case "ArrowLeft": next = (index + count - 1) % count; break;
    case "ArrowRight": next = (index + 1) % count; break;
    case "Home": next = 0; break;
    case "End": next = count - 1; break;
    default: return;
  }
  event.preventDefault();
  setCreateDeviceType(deviceCreateTabs[next].type);
  (event.currentTarget as HTMLButtonElement).parentElement?.querySelectorAll<HTMLButtonElement>("button")[next]?.focus();
}

function setCreateDeviceType(value: CreateDeviceType): void {
  if (editingId.value !== null || savingDevice.value || deviceCreation.value) return;
  const form = deviceForm.value;
  if (form.type === value || form.type === "local") return;
  const root = form.root_path === defaultDeviceRoot(form.type) ? defaultDeviceRoot(value) : form.root_path;
  clearPastedDevice();
  clearDeviceCredentials();
  clearHttpsInstall();
  advancedOpen.value = false;
  deviceForm.value = { ...form, type: value, root_path: root };
  deviceFormError.value = "";
  httpsCredentialError.value = "";
}

function openEditDevice(row: ManagedDevice) {
  if (showDeviceDialog.value || savingDevice.value || !isSupportedDevice(row)) return;
  clearDeviceEditor();
  editingDevice.value = row;
  deviceEditorTab.value = "basic";
  initializeDirectoryDraft(row);
  deviceFormError.value = "";
  editingId.value = row.id;
  deviceForm.value = deviceFormFrom(row);
  showDeviceDialog.value = true;
}

function actionError(error: unknown, fallback: string): string {
  return deviceErrorMessage(error instanceof ApiError ? error : undefined, error instanceof Error ? error.message : fallback);
}

async function refreshDeviceCreation(current: () => boolean): Promise<boolean> {
  const state = deviceCreation.value;
  if (state?.stage !== "confirmed" && state?.stage !== "reconcile") return false;
  const refreshError = state.stage === "confirmed" ? "settings.devices.createdRefreshFailed" : "settings.devices.createUnconfirmed";
  const list = await store.loadManagedDevices().catch(() => { throw new DeviceCreationError(t(refreshError)); });
  if (!current()) return false;
  if (state.stage === "confirmed") {
    if (!list.items.some(row => row.id === state.id && row.device_id === state.device_id && row.type === state.type && !row.managed_by)) {
      throw new DeviceCreationError(t(refreshError));
    }
  } else if (!list.items.some(row => matchesDeviceCreation(row, state.payload, state.suppliedCredential))) {
    deviceCreation.value = null;
    throw new DeviceCreationError(t("settings.devices.createConflict"));
  }
  return true;
}

async function saveNewDevice(payload: DeviceCreationWrite, current: () => boolean): Promise<boolean> {
  const previous = deviceCreation.value;
  if (previous?.stage !== "reconcile") {
    const form = deviceForm.value;
    const suppliedCredential = !!form.device_token.trim();
    try {
      const receipt = await devicesApi.create(deviceWriteRequest(payload, form));
      if (!current()) return false;
      if (receipt?.created !== true || typeof receipt.id !== "string" || !receipt.id || receipt.device_id !== payload.device_id) {
        throw new Error("Missing or mismatched device creation receipt");
      }
      clearDeviceCredentials();
      deviceCreation.value = { stage: "confirmed", type: payload.type, id: receipt.id, device_id: receipt.device_id };
    } catch (error) {
      if (!current()) return false;
      if (previous?.stage === "unconfirmed" && error instanceof ApiError && error.status === 409 && error.code === "DEVICE_ID_EXISTS") {
        // A repeat create cannot insert the same UID. Only the current owner's matching row confirms success.
        clearDeviceCredentials();
        deviceCreation.value = { stage: "reconcile", payload, suppliedCredential };
      } else if (!(error instanceof ApiError) || error.status === 0 || error.status === 408 || error.status >= 500) {
        deviceCreation.value = { stage: "unconfirmed", payload, suppliedCredential };
        throw new DeviceCreationError(t("settings.devices.createUnconfirmed"));
      } else {
        throw error;
      }
    }
  }
  return refreshDeviceCreation(current);
}

async function savePastedDevice(form: Extract<DeviceFormState, { type: "http" | "ws" }>, editorCurrent: () => boolean): Promise<boolean> {
  const draft = pastedDevice.value;
  const engine = importEngine.value;
  if (!draft || !engine || !draft.selectionCurrent()) return false;
  const payload = buildDevicePayload(form);
  const common = {
    format: "anywhere-device", version: 1, name: payload.name,
    root_path: payload.config.root_path, device_token: form.device_token.trim(),
  } as const;
  const configuration: DeviceShareConfiguration = payload.type === "http" ? {
    ...common, type: "http", base_url: payload.base_url,
    ...(payload.tls_ca_pem ? { tls_ca_pem: payload.tls_ca_pem } : {}),
    ...(draft.runtimeDeviceId ? { runtime_device_id: draft.runtimeDeviceId } : {}),
  } : { ...common, type: "ws", ws: payload.ws };
  const engineRevision = engineShareRevision(engine);
  const attempt = shareAttempt.value ?? { requestId: crypto.randomUUID(), engineRevision };
  shareAttempt.value = attempt;
  const controller = new AbortController();
  shareImportController = controller;
  const current = () => editorCurrent() && draft.selectionCurrent() && !controller.signal.aborted
    && shareImportController === controller && attempt.engineRevision === engineShareRevision(importEngine.value);
  try {
    if (!current()) return false;
    const receipt = await devicesApi.importShare({
      configuration, connection_id: engine.connection_id, expected_connection_revision: engine.connection_revision, request_id: attempt.requestId,
      ...(payload.description ? { description: payload.description } : {}),
    }, controller.signal);
    if (!current()) return false;
    if (typeof receipt?.id !== "string" || !receipt.id || typeof receipt.device_id !== "string" || !receipt.device_id
      || typeof receipt.created !== "boolean") throw new Error("Invalid device import receipt");
    shareImportController = undefined;
    clearPastedDevice();
    deviceCreation.value = { stage: "confirmed", type: configuration.type, ...receipt };
  } catch (error) {
    if (!current()) return false;
    const failure = error instanceof ApiError ? error : undefined;
    if (failure?.code === "ENGINE_CONTEXT_STALE" || failure?.code === "ENGINE_TRANSPORT_KEY_STALE") {
      clearPastedDevice();
      deviceForm.value = { ...deviceFormFrom(), type: form.type };
      deviceFormError.value = t("settings.devices.share.contextChanged");
      void engineDirectory.value?.load();
      return false;
    }
    const key = deviceShareImportErrorKey(failure?.code);
    shareRetryNeeded.value = key === "settings.devices.share.importFailed"
      && (!failure || failure.status === 0 || failure.status === 408 || failure.status >= 500);
    deviceFormError.value = t(shareRetryNeeded.value ? "settings.devices.share.receiptUnknown" : key);
    return false;
  } finally {
    if (shareImportController === controller) shareImportController = undefined;
  }
  return refreshDeviceCreation(editorCurrent);
}

/** The wizard's Back: return to the target step, keeping the draft identity so a retry can recover a committed receipt. */
function editHttpsInstallSettings(): void {
  if (savingDevice.value || !httpsInstallConfirmation.value || deviceCreation.value) return;
  clearHttpsInstallConfirmation();
  deviceFormError.value = "";
}

/** Back is offered on every step but the first: the target has nothing earlier to return to. */
function installWizardCanGoBack(): boolean {
  return isHttpsInstallWizard.value && installWizardStep.value !== "target" && installWizardStep.value !== "done" && !savingDevice.value;
}

const httpsInstallRecheckCodes = new Set([
  "HTTPS_INSTALL_CONFIRMATION_EXPIRED",
  "SSH_DEVICE_HOST_KEY_MISMATCH", "ENGINE_CONTEXT_STALE", "ENGINE_TRANSPORT_KEY_STALE",
  "SSH_DEVICE_RUNTIME_CHANGED", "SSH_DEVICE_RUNTIME_EXISTING_STALE",
  "SSH_DEVICE_RUNTIME_STORAGE_UNSAFE", "SSH_DEVICE_INSTALL_PATH_UNSAFE", "SSH_DEVICE_SYSTEMD_REGISTRY_UNAVAILABLE",
  "SSH_DEVICE_INSTALL_ARTIFACT_CONFLICT", "HTTPS_INSTALL_RUNTIME_REGISTERED",
  "SSH_DEVICE_RUNTIME_AMBIGUOUS", "SSH_DEVICE_RUNTIME_EXISTING_AMBIGUOUS", "SSH_DEVICE_RUNTIME_EXISTING_UNVERIFIED",
  "SSH_DEVICE_RUNTIME_REINSTALL_RECOVERY_REQUIRED",
]);

function installErrorMessage(code: string | undefined, checking: boolean, httpsPort: number): string {
  switch (code) {
    case "INVALID_ARGUMENT": return t("settings.devices.httpsInstall.invalidSettings");
    case "HTTPS_INSTALL_INVALID_INPUT": return t(checking ? "settings.devices.httpsInstall.invalidSettings" : "settings.devices.httpsInstall.invalidConfirmation");
    case "HTTPS_INSTALL_CONFIRMATION_EXPIRED": return t("settings.devices.httpsInstall.expired");
    case "SSH_DEVICE_RUNTIME_CHANGED": return t("settings.devices.httpsInstall.runtimeChanged");
    case "HTTPS_INSTALL_REQUEST_CONFLICT": return t("settings.devices.httpsInstall.requestConflict");
    case "HTTPS_INSTALL_BUSY": return t("settings.devices.httpsInstall.busy");
    case "ENGINE_CONTEXT_REQUIRED":
    case "ENGINE_CONNECTION_NOT_FOUND":
    case "ENGINE_CONNECTION_REMOVED":
    case "ENGINE_OWNER_MISMATCH": return t("settings.devices.httpsInstall.chooseEngine");
    case "ENGINE_CONTEXT_STALE":
    case "ENGINE_TRANSPORT_KEY_STALE": return t("settings.devices.httpsInstall.engineChanged");
    case "ENGINE_RESOURCE_SHARING_REQUIRED": return t("settings.devices.httpsInstall.sharingRequired");
    case "SSH_DEVICE_UNSUPPORTED": return t("settings.devices.httpsInstall.unavailable");
    case "SSH_DEVICE_RUNTIME_PREREQUISITES_UNAVAILABLE": return t("settings.devices.https.runtimePrerequisites");
    case "SSH_DEVICE_ACCOUNT_ROOT": return t("settings.devices.httpsInstall.rootRefusedShort");
    case "SSH_DEVICE_ACCOUNT_TOOLS_UNAVAILABLE": return t("settings.devices.httpsInstall.accountToolsUnavailable");
    case "SSH_DEVICE_ACCOUNT_EXISTS": return t("settings.devices.httpsInstall.accountExists");
    case "SSH_DEVICE_ACCOUNT_UNVERIFIED": return t("settings.devices.httpsInstall.accountUnverified");
    case "SSH_DEVICE_ACCOUNT_CREATE_FAILED": return t("settings.devices.httpsInstall.accountCreateFailed");
    case "SSH_DEVICE_AUTH_REQUIRED": return t("settings.devices.ssh.error.authRequired");
    case "SSH_DEVICE_RUST_ARTIFACT_UNAVAILABLE":
    case "SSH_DEVICE_ARTIFACT_UNAVAILABLE": return t("settings.devices.httpsInstall.artifactUnavailable");
    case "SSH_DEVICE_RUST_ARTIFACT_REJECTED": return t("settings.devices.httpsInstall.artifactRejected");
    case "SSH_DEVICE_TARGET_UNSUPPORTED": return t("settings.devices.ssh.error.targetUnsupported");
    case "SSH_DEVICE_CONNECT_FAILED": return t("settings.devices.ssh.error.connectFailed");
    case "SSH_DEVICE_HANDSHAKE_FAILED": return t("settings.devices.ssh.error.handshakeFailed");
    case "SSH_DEVICE_HOST_KEY_MISMATCH": return t("settings.devices.ssh.error.hostKeyMismatch");
    case "SSH_DEVICE_SYSTEMD_USER_UNAVAILABLE": return t("settings.devices.httpsInstall.systemdUnavailable");
    case "SSH_DEVICE_INSTALL_CONFLICT": return t("settings.devices.httpsInstall.installConflict");
    case "SSH_DEVICE_RUNTIME_STORAGE_UNSAFE": return t("settings.devices.httpsInstall.storageUnsafe");
    case "SSH_DEVICE_INSTALL_PATH_UNSAFE": return t("settings.devices.httpsInstall.pathUnsafe");
    case "SSH_DEVICE_SYSTEMD_REGISTRY_UNAVAILABLE": return t("settings.devices.httpsInstall.registryUnavailable");
    case "SSH_DEVICE_INSTALL_ARTIFACT_CONFLICT": return t("settings.devices.httpsInstall.artifactConflict");
    case "HTTPS_INSTALL_RUNTIME_REGISTERED": return t("settings.devices.httpsInstall.runtimeRegistered");
    case "SSH_DEVICE_RUNTIME_AMBIGUOUS":
    case "SSH_DEVICE_RUNTIME_EXISTING_AMBIGUOUS": return t("settings.devices.httpsInstall.runtimeAmbiguous");
    case "SSH_DEVICE_RUNTIME_EXISTING_UNVERIFIED": return t("settings.devices.httpsInstall.runtimeUnverified");
    case "SSH_DEVICE_RUNTIME_LEGACY_LAYOUT_IN_USE": return t("settings.devices.httpsInstall.legacyLayoutInUse");
    case "SSH_DEVICE_RUNTIME_REINSTALL_DEPENDENCIES": return t("settings.devices.httpsInstall.reinstallDependencies");
    case "SSH_DEVICE_RUNTIME_REINSTALL_RECOVERY_REQUIRED": return t("settings.devices.httpsInstall.reinstallRecoveryRequired");
    case "SSH_DEVICE_RUNTIME_PORT_IN_USE": return t("settings.devices.httpsInstall.portInUse", { port: String(httpsPort) });
    case "SSH_DEVICE_INSTALL_IN_PROGRESS": return t("settings.devices.httpsInstall.inProgress");
    case "HTTPS_INSTALL_HOST_DENIED": return t("settings.devices.httpsInstall.hostDenied");
    case "ENGINE_CREDENTIAL_UNAVAILABLE":
    case "ENGINE_TRANSPORT_KEY_UNSUPPORTED":
    case "HTTPS_INSTALL_ENGINE_UNAVAILABLE": return t("settings.devices.httpsInstall.engineUnavailable");
    case "HTTPS_INSTALL_DEVICE_UNREACHABLE": return t("settings.devices.httpsInstall.verifyFailed");
    case "DEVICE_PROTOCOL_INCOMPATIBLE": return t("settings.devices.protocolIncompatible");
    case "SSH_DEVICE_ARTIFACT_INCOMPATIBLE": return t("settings.devices.https.artifactIncompatible");
    case "DEVICE_TLS_VERIFICATION_FAILED": return t("settings.devices.https.tlsFailed");
    case "HTTPS_INSTALL_INVALID_RECEIPT": return t(checking ? "settings.devices.httpsInstall.checkFailed" : "settings.devices.httpsInstall.invalidReceipt");
    default: return sshDeviceErrorMessage(code) || t(checking ? "settings.devices.httpsInstall.checkFailed" : "settings.devices.httpsInstall.failed");
  }
}

function matchesHttpsInstallSettings(draft: HttpsInstallDraft): boolean {
  const form = deviceForm.value;
  const { connection_id, request_id } = draft.input;
  return form.type === "https-install"
    && JSON.stringify(draft.input) === JSON.stringify(buildHttpsDeviceHostCheck(form, connection_id, request_id));
}

function acceptHttpsInstallReceipt(receipt: HttpsDeviceInstallResult): boolean {
  if (receipt?.created !== true || typeof receipt.id !== "string" || !receipt.id
    || typeof receipt.device_id !== "string" || !receipt.device_id) return false;
  clearDeviceCredentials();
  clearHttpsInstallConfirmation();
  deviceCreation.value = { stage: "confirmed", type: "http", id: receipt.id, device_id: receipt.device_id };
  return true;
}

/** Record the root risk acceptance; the ordinary install button then carries it to the server. */
function acceptRootRisk(): void {
  rootRiskAccepted.value = true;
  showRootRiskConfirm.value = false;
}

async function saveHttpsInstall(form: Extract<DeviceFormState, { type: "https-install" }>, editorCurrent: () => boolean): Promise<void> {
  const engine = installEngine.value, directory = engineDirectory.value;
  if (!engine || !directory) return;
  const previous = httpsInstallDraft.value;
  const input = buildHttpsDeviceHostCheck(form, engine.connection_id, previous?.input.request_id ?? crypto.randomUUID());
  const sameDraft = previous && sameInstallEngine(previous) && JSON.stringify(previous.input) === JSON.stringify(input);
  const confirmation = httpsInstallConfirmation.value;
  if (confirmation && (!sameDraft || deviceInstallStepDisabled.value)) return;
  if (!sameDraft && previous) input.request_id = crypto.randomUUID();
  const draft = sameDraft ? previous : { input, engine, directory, ownerVersion: userScopeVersion() };
  httpsInstallDraft.value = draft;
  const sameOperation = () => editorCurrent() && httpsInstallDraft.value === draft && sameInstallEngine(draft);
  const current = () => sameOperation() && matchesHttpsInstallSettings(draft);

  savingDevice.value = true;
  try {
    if (!confirmation) {
      const result = await devicesApi.checkHttpsInstallHost(draft.input);
      if (!current()) return;
      if (!result?.confirmation_id || result.host !== draft.input.ssh.host || result.port !== draft.input.ssh.port
        || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(result.fingerprint)) throw new Error("Invalid HTTPS host check receipt");
      // A port another service already answers on cannot be installed on. Saying so here, while the form is
      // still open, is the difference between an error and a correction: the port is named, an unused one is
      // offered, and the field holding it is put in front of the user with the value ready to replace.
      if (result.port_conflict) {
        httpsInstallConfirmation.value = null;
        advancedOpen.value = true;
        const suggested = result.port_conflict.suggested_port;
        if (suggested) deviceForm.value.https_port = String(suggested);
        // Two sentences, because one of them promises a value that is only there when the host could offer it.
        deviceFormError.value = suggested
          ? t("settings.devices.httpsInstall.portTakenBy", { port: draft.input.https_port, holder: result.port_conflict.holder, suggestion: suggested })
          : t("settings.devices.httpsInstall.portTaken", { port: draft.input.https_port, holder: result.port_conflict.holder });
        return;
      }
      httpsInstallConfirmation.value = result;
      switchingToCreatedAccount.value = false;
      // Root is a deliberate choice, made visible before the password is spent: the warning is the only thing
      // between the user and the risk, and accepting it is what lets the install carry the acknowledgement.
      if (result.root_warning === true && !rootRiskAccepted.value) showRootRiskConfirm.value = true;
      return;
    }
    const { connection_id, request_id } = draft.input;
    const setup = rootAccountSetup.value;
    if (setup) {
      // The host refused root. The root password is spent here, once, on creating the account that will install.
      const rootPassword = httpsInstallPassword.value;
      httpsInstallPassword.value = "";
      const created = await devicesApi.createHttpsInstallAccount({ connection_id, request_id, confirmation_id: confirmation.confirmation_id,
        password: rootPassword, username: setup.username.trim(), new_password: setup.password, remember_password: httpsInstallRememberPassword.value });
      if (!current()) return;
      if (created?.username !== setup.username.trim()) throw new Error("Invalid account creation receipt");
      createdRuntimeAccount.value = created.username;
      // From here on the new account installs. The host is the one just verified, so its fingerprint carries over.
      httpsInstallConfirmation.value = null;
      httpsInstallPassword.value = "";
      deviceForm.value.username = created.username;
      // The refusal belonged to the root login, which is over: the wizard's "create an account" step is done.
      // Leaving it set would send the wizard straight back here once the host is checked for the new account.
      rootAccountSetup.value = null;
      // So did the acceptance of root's risk: it was an answer about signing in as root, and the installation
      // no longer does. Left standing, every later request would keep declaring a risk nobody is taking.
      rootRiskAccepted.value = false;
      switchingToCreatedAccount.value = true;
      deviceFormError.value = "";
      ElMessage.success(t("settings.devices.httpsInstall.accountCreated", { username: created.username }));
      await saveHttpsInstall(deviceForm.value as Extract<DeviceFormState, { type: "https-install" }>, editorCurrent);
      return;
    }
    const remembered = confirmation.password_remembered === true;
    const receipt = await devicesApi.installHttpsDevice({ connection_id, request_id, confirmation_id: confirmation.confirmation_id,
      // A remembered password is supplied by the server; sending one would be a second copy of the same secret.
      ...(remembered ? {} : { password: httpsInstallPassword.value }),
      // Only the user can ask to keep a password, and the form offers no such choice for root: root is never
      // kept. Sending the flag for root would declare a choice nobody made.
      ...(deviceForm.value.username.trim() === "root" ? {} : { remember_password: httpsInstallRememberPassword.value }),
      ...(rootRiskAccepted.value ? { accept_root_risk: true } : {}) });
    httpsInstallPassword.value = "";
    if (!current()) return;
    if (!acceptHttpsInstallReceipt(receipt)) {
      clearHttpsInstallConfirmation();
      deviceFormError.value = t("settings.devices.httpsInstall.invalidReceipt");
      return;
    }
    if (await refreshDeviceCreation(current)) finishDeviceSave(false);
  } catch (error) {
    if (!current()) return;
    const code = error instanceof ApiError ? error.code : undefined;
    // Keep the identity of a normal installation so it can recover a committed receipt.
    if (code && httpsInstallRecheckCodes.has(code)) clearHttpsInstallConfirmation();
    if (code === "SSH_DEVICE_RUNTIME_STORAGE_UNSAFE") advancedOpen.value = true;
    if (code === "SSH_DEVICE_RUNTIME_PORT_IN_USE") {
      // The port is a field to edit, not a dead end. The confirmation is dropped, which puts the wizard back on
      // its first step with the port field in reach; the section holding the port opens, the holder is named
      // when the host said who it was, and checking the host again brings a suggested free port with it.
      advancedOpen.value = true;
      const holder = error instanceof ApiError && error.detail ? error.detail : undefined;
      deviceFormError.value = holder
        ? t("settings.devices.httpsInstall.portTakenRemote", { port: String(draft.input.https_port), holder })
        : t("settings.devices.httpsInstall.portInUse", { port: String(draft.input.https_port) });
      clearHttpsInstallConfirmation();
      try {
        // The remembered password is what lets this look without asking. A fresh check also names the holder
        // again and carries the suggestion, so the field can be filled before the user sees it.
        const rechecked = await devicesApi.checkHttpsInstallHost(draft.input);
        if (current() && rechecked?.port_conflict?.suggested_port) {
          deviceForm.value.https_port = String(rechecked.port_conflict.suggested_port);
          deviceFormError.value += t("settings.devices.httpsInstall.portSuggestion", { suggestion: rechecked.port_conflict.suggested_port });
        }
      } catch { /* no suggestion is better than a wrong one; the message already names the field */ }
      return;
    }
    if (code === "SSH_DEVICE_ACCOUNT_ROOT") {
      // Root cannot carry the Runtime: this code only ever comes from a signed-in root, so the answer is a
      // dedicated account and the wizard grows the step that creates one. Reopening the root warning here
      // instead sent the user round one loop — accept, submit, refused — with no way on.
      httpsInstallPassword.value = "";
      deviceFormError.value = "";
      rootAccountSetup.value = { username: "", password: "" };
      showRootRiskConfirm.value = false;
      return;
    }
    // A remembered password that no longer works is dropped server-side; ask for it again on this step.
    if (code === "SSH_DEVICE_AUTH_REQUIRED" && confirmation) {
      // The field is `true` or absent; `undefined` is not part of the declared shape.
      const { password_remembered: _dropped, ...rest } = confirmation;
      httpsInstallConfirmation.value = rest;
    }
    const reason = error instanceof DeviceCreationError ? error.message : installErrorMessage(code, !confirmation, draft.input.https_port);
    // An account the host confirmed it created is on the host whether or not the installation worked. Say so,
    // so it is never left behind unnoticed. While the account step is still on screen nothing was created yet.
    const kept = rootAccountSetup.value ? null : createdRuntimeAccount.value;
    deviceFormError.value = kept ? `${reason} ${t("settings.devices.httpsInstall.accountKept", { username: kept })}` : reason;
    switchingToCreatedAccount.value = false;
  } finally {
    if (sameOperation()) savingDevice.value = false;
  }
}

function finishDeviceSave(editing: boolean): void {
  const creation = deviceCreation.value;
  let message = "settings.devices.added";
  if (editing) message = "settings.devices.updated";
  else if (deviceForm.value.type === "https-install") message = "settings.devices.httpsInstall.saved";
  else if (creation?.stage === "confirmed" && creation.created === false) message = "settings.devices.share.alreadyAdded";
  savingDevice.value = false;
  showDeviceDialog.value = false;
  void refreshDeviceStatus({ force: true, afterPending: true });
  ElMessage.success(t(message));
}

async function saveDevice(): Promise<void> {
  if (!showDeviceDialog.value || savingDevice.value || deviceSaveDisabled.value || editingDevice.value?.managed_by) return;
  const version = deviceEditorGeneration, owner = userScopeVersion();
  const current = () => showDeviceDialog.value && version === deviceEditorGeneration && owner === userScopeVersion();
  const id = editingId.value;
  const row = editingDevice.value;
  const form = deviceForm.value;
  const creation = deviceCreation.value;
  const errorKey = creation ? undefined : validateDeviceForm(form, row, wsEngineChoices.value);
  const credentialError = errorKey === "settings.devices.https.errTokenRequired" || errorKey === "settings.devices.https.errTokenInvalid";
  httpsCredentialError.value = credentialError ? t(errorKey) : "";
  deviceFormError.value = errorKey && !credentialError ? t(errorKey) : "";
  if (errorKey) {
    if (advancedErrorKeys.has(errorKey)) advancedOpen.value = true;
    return;
  }
  if (form.type === "https-install" && !creation) {
    if (id === null) await saveHttpsInstall(form, current);
    return;
  }

  savingDevice.value = true;
  try {
    if (creation?.stage === "confirmed") {
      if (!await refreshDeviceCreation(current)) return;
    } else if (id === null) {
      if (form.type !== "http" && form.type !== "ws") return;
      if (pastedDevice.value) {
        if (!await savePastedDevice(form, current)) return;
      } else {
        const payload = creation?.payload ?? buildDevicePayload(form);
        if (!await saveNewDevice(payload, current)) return;
      }
    } else if (form.type !== "https-install") {
      await devicesApi.update({ id, ...deviceWriteRequest(buildDevicePayload(form, row), form) });
      if (!current()) return;
      clearDeviceCredentials();
      await store.loadManagedDevices();
    } else return;
    if (current()) finishDeviceSave(id !== null);
  } catch (err) {
    if (!current()) return;
    if ((form.type === "ws" || form.type === "http") && !(err instanceof DeviceCreationError)) {
      // Upstream error text may contain values submitted in the write request.
      const code = err instanceof ApiError ? err.code : undefined;
      if (form.type === "http" && (code === "DEVICE_TOKEN_REQUIRED" || code === "DEVICE_TOKEN_INVALID")) {
        httpsCredentialError.value = t(code === "DEVICE_TOKEN_REQUIRED" ? "settings.devices.https.errTokenRequired" : "settings.devices.https.errTokenInvalid");
      } else if (form.type === "http" && code === "DEVICE_TLS_CA_INVALID") {
        deviceFormError.value = t("settings.devices.https.errCaPem");
      } else {
        deviceFormError.value = scopedDeviceErrorMessage(form.type, code) || t("settings.devices.saveFailed");
      }
    } else {
      deviceFormError.value = actionError(err, t("settings.devices.saveFailed"));
    }
  } finally {
    if (current()) savingDevice.value = false;
  }
}

async function deleteDevice(row: ManagedDevice) {
  try {
    await ElMessageBox.confirm(
      t("settings.devices.deleteConfirm", { name: deviceDisplayName(row), id: row.device_id }),
      t("settings.devices.deleteTitle"),
      { type: "warning" },
    );
    await devicesApi.remove(row.id);
    await store.loadManagedDevices();
    ElMessage.success(t("settings.common.deleted"));
  } catch { /* cancelled */ }
}

const deviceOperation = shallowRef<symbol | null>(null);
const deviceActionsBusy = computed(() => deviceOperation.value !== null);
const showTestDialog = ref(false);
const testResult = ref<DeviceTestResult | null>(null);
const stopActionReset = onUserScopeReset(resetDeviceActions);
onBeforeUnmount(() => { stopActionReset(); resetDeviceActions(); });

function resetDeviceActions(): void {
  deviceOperation.value = null;
  testResult.value = null;
  showTestDialog.value = false;
}

/** Capability labels: filter out internal fields and translate them. file is required by the contract and is not shown. */
function displayCapabilities(caps: Record<string, unknown>) {
  const result: Array<{ key: string; label: string; value: boolean }> = [];
  if (Array.isArray(caps.extensions)) {
    result.push({ key: "pty", label: t("settings.devices.capShell"), value: caps.extensions.includes("pty") });
  } else if ("shell" in caps) {
    result.push({ key: "shell", label: t("settings.devices.capShell"), value: Boolean(caps.shell) });
  }
  if ("mcp_spawn" in caps) {
    result.push({ key: "mcp_spawn", label: t("settings.devices.capMcpSpawn"), value: Boolean(caps.mcp_spawn) });
  }
  return result;
}

const testCapRows = computed(() => {
  const caps = testResult.value?.capabilities;
  if (!caps) return [];
  return displayCapabilities(caps as Record<string, unknown>);
});

const testSandboxNote = computed(() => {
  const caps = testResult.value?.capabilities;
  if (!caps || caps.os !== "windows") return "";
  if (caps.sandbox === "none") return t("settings.devices.windowsSandboxNotVerified");
  const features = caps.sandbox_features;
  if (caps.sandbox !== "windows-acl-write" || !features || typeof features !== "object") return "";
  const declared = features as Record<string, unknown>;
  return declared.read_deny === false && declared.write_deny === false && declared.multiple_write_roots === true
    && declared.enforcement === "partial" ? t("settings.devices.windowsSandboxPartial") : "";
});

const testMetaLine = computed(() => {
  const caps = testResult.value?.capabilities as Record<string, unknown> | undefined;
  if (!caps) return "";
  const raw = caps.system_info;
  const sys = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  const parts = [sys.os, sys.arch, sys.hostname]
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter(Boolean);
  const root = typeof caps.root_path === "string" ? caps.root_path.trim() : "";
  if (parts.length && root) return `${parts.join(" · ")} · ${root}`;
  if (parts.length) return parts.join(" · ");
  return root;
});

async function testDevice(row: ManagedDevice): Promise<void> {
  if (deviceActionsBusy.value || !row.enabled || row.type === "ssh") return;
  const engineProbed = isEngineProbedDevice(row);
  // A WebSocket device is tested through the Engine that issued it; every other Engine-probed device through
  // the one the page is on.
  const engine = engineProbed ? deviceSourceEngine(row) ?? builtinEngine.value : null;
  if (engineProbed && (!engine || engine.owner_user_id !== userScopeOwner())) {
    testResult.value = { ok: false, error: selectDeviceTestEngineMessage(row.type) };
    showTestDialog.value = true;
    return;
  }
  const directory = engineDirectory.value;
  const op = Symbol();
  const owner = userScopeVersion();
  const current = () => owner === userScopeVersion() && deviceOperation.value === op;
  const engineCurrent = () => !engineProbed || (engineDirectory.value === directory
    && engineDirectory.value?.items.value.includes(engine!));
  const fallback = t("settings.devices.testRequestFailed");
  deviceOperation.value = op;
  try {
    const result = await devicesApi.test(row.id, engine ? { connection_id: engine.connection_id } : undefined);
    if (!current() || !engineCurrent()) return;
    testResult.value = result.ok === true ? { ...result, ok: true } : {
      ok: false,
      error: scopedDeviceErrorMessage(row.type, result.error_code) || deviceErrorMessage({ code: result.error_code }, engineProbed ? fallback : result.error || fallback),
    };
    showTestDialog.value = true;
    if (result.ok === true && !engineProbed) applyTestCapabilities(row.device_id, result.capabilities);
  } catch (err) {
    if (!current() || !engineCurrent()) return;
    // Upstream diagnostic errors may include credential values.
    const error = err instanceof ApiError ? err : undefined;
    const message = scopedDeviceErrorMessage(row.type, error?.code)
      || (engineProbed ? deviceErrorMessage(error, fallback) : actionError(err, fallback));
    if (engineProbed) {
      testResult.value = { ok: false, error: message };
      showTestDialog.value = true;
    } else ElMessage.error(message);
  } finally {
    if (current() && engineProbed && engineCurrent()) await refreshDeviceStatus({ force: true, afterPending: true });
    if (current()) deviceOperation.value = null;
  }
}

function applyTestCapabilities(
  deviceId: string,
  caps: Record<string, unknown> | undefined,
) {
  if (!caps) return;
  const rawSys = caps.system_info;
  const systemInfo = rawSys && typeof rawSys === "object" && !Array.isArray(rawSys)
    ? (rawSys as Record<string, unknown>)
    : undefined;
  const rootPath = typeof caps.root_path === "string" ? caps.root_path : undefined;
  const current = store.deviceInfo[deviceId];
  store.deviceInfo[deviceId] = {
    ...current,
    device_id: deviceId,
    online: true,
    ...(current?.capabilities ? { capabilities: current.capabilities } : {}),
    system_info: { ...current?.system_info, ...systemInfo },
    ...(rootPath ? { root_path: rootPath } : {}),
  };
  // /test may return a partial diagnostic map; refresh the canonical Device facts rather than inventing them.
  void refreshDeviceStatus({ force: true });
}

defineExpose({ openCreateDevice });
</script>

<style scoped src="./DevicesSettings.css"></style>

<style scoped>
.https-install-summary {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: var(--space-2) var(--space-3);
  margin: var(--space-3) 0 var(--space-4);
}
.https-install-summary dt {
  color: var(--color-text-secondary);
}
.https-install-summary dd {
  margin: 0;
}
@media (max-width: 420px) {
  .device-option-group {
    width: 100%;
    gap: var(--space-2);
  }
  .device-option-group :deep(.el-radio-button) {
    flex: 1 1 100%;
    min-width: 0;
  }
  .device-option-group :deep(.el-radio-button__inner) {
    width: 100%;
    white-space: normal;
    border: var(--el-border);
    border-radius: var(--el-border-radius-base);
    box-shadow: none;
  }
  .editor-footer > div {
    flex-wrap: wrap;
  }
}
.ssh-host-confirmation {
  overflow-wrap: anywhere;
}
.test-panel {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
.test-status {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-3-5);
  border-radius: var(--radius-medium);
  border: 1px solid var(--color-border-light, #e8e2d8);
  background: var(--color-bg-secondary, #f7f4ee);
}
.test-status.is-ok {
  border-color: color-mix(in srgb, var(--el-color-success) 28%, var(--color-border-light, #e8e2d8));
  background: color-mix(in srgb, var(--el-color-success) 8%, var(--color-bg-secondary, #f7f4ee));
}
.test-status.is-fail {
  border-color: color-mix(in srgb, var(--el-color-danger) 28%, var(--color-border-light, #e8e2d8));
  background: color-mix(in srgb, var(--el-color-danger) 8%, var(--color-bg-secondary, #f7f4ee));
}
.test-status-icon {
  width: var(--size-7);
  height: var(--size-7);
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-sm);
  font-size: var(--font-size-md);
}
.test-status.is-ok .test-status-icon {
  color: var(--el-color-success);
  background: color-mix(in srgb, var(--el-color-success) 16%, transparent);
}
.test-status.is-fail .test-status-icon {
  color: var(--el-color-danger);
  background: color-mix(in srgb, var(--el-color-danger) 16%, transparent);
}
.test-status-copy {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding-top: var(--space-0-5);
}
.test-status-title {
  font-size: var(--font-size-md);
  font-weight: 600;
  color: var(--color-text-primary, #2d2a26);
}
.test-status-sub {
  font-size: var(--font-size-xs);
  line-height: 1.45;
  color: var(--color-text-secondary, #756f68);
  word-break: break-all;
}
.test-section {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.test-section-label {
  font-size: var(--font-size-xs);
  font-weight: 600;
  color: var(--color-text-tertiary, #9e978d);
}
.test-cap-list {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--color-border-light, #e8e2d8);
  border-radius: var(--radius-medium);
  overflow: hidden;
}
.test-cap-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-2-25) var(--space-3);
  background: var(--color-bg-secondary, #f7f4ee);
}
.test-cap-row + .test-cap-row {
  border-top: 1px solid var(--color-border-lighter, #efe9df);
}
.test-cap-name {
  font-size: var(--font-size-sm);
  color: var(--color-text-primary, #2d2a26);
}
.test-cap-value {
  font-size: var(--font-size-xs);
  font-weight: 500;
}
.test-cap-value.is-on { color: var(--el-color-success); }
.test-cap-value.is-off { color: var(--color-text-tertiary, #9e978d); }
</style>
