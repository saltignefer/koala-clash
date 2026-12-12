import React, { useState } from 'react'
import { toast } from 'sonner'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'
import meow from '../../../../../shared/meow.json'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@renderer/components/ui/select'
import ConfirmModal, { ConfirmButton } from '@renderer/components/base/base-confirm'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { useControledMihomoConfig } from '@renderer/hooks/use-controled-mihomo-config'
import { platform } from '@renderer/utils/init'
import {
  checkAutoRun,
  checkElevateTask,
  deleteElevateTask,
  enableAutoRun,
  getEffectiveLogLevel,
  isPortable,
  mihomoApplyLogLevel,
  mihomoVersion,
  notDialogQuit,
  relaunchApp,
  restartCore,
  serviceStatus
} from '@renderer/utils/ipc'
import {
  Group,
  InlineLink,
  NumberInput,
  ProfileBadge,
  Row,
  Section,
  Segmented,
  SwitchRow,
  useDraft,
  useGoToSetting,
  useIntParser
} from '../ui'
import { ServiceRow, TaskRow } from './core-rights'

const isWin = platform === 'win32'
const LOG_LEVELS: LogLevel[] = ['silent', 'error', 'warning', 'info', 'debug']

const CoreSection: React.FC = () => {
  const { t } = useTranslation()
  const intIn = useIntParser()
  const { appConfig, patchAppConfig } = useAppConfig()
  const { controledMihomoConfig, patchControledMihomoConfig } = useControledMihomoConfig()
  const {
    maxLogDays = 7,
    corePermissionMode = 'elevated',
    customLogLevel = false,
    diffWorkDir = false
  } = appConfig || {}
  const { ipv6 = false, 'log-level': controledLogLevel = 'info' } = controledMihomoConfig || {}

  const { data: version } = useSWR('mihomoVersion', mihomoVersion)
  const { data: logLevelInfo, mutate: mutateLogLevel } = useSWR(
    'getEffectiveLogLevel',
    getEffectiveLogLevel
  )
  const { data: taskCreated, mutate: mutateTask } = useSWR(
    isWin ? 'checkElevateTask' : null,
    checkElevateTask
  )
  const { data: portable } = useSWR('isPortable', isPortable)
  // undefined only while the first check runs
  const { data: service, mutate: mutateService } = useSWR('serviceStatus', () =>
    serviceStatus().catch(() => 'unknown' as const)
  )
  const goToSetting = useGoToSetting()

  const logLevel = logLevelInfo?.value ?? controledLogLevel
  const [dialog, setDialog] = useState<'grant' | 'ungrant' | null>(null)

  const logDays = useDraft(maxLogDays, intIn(1, 365), (v) => patchAppConfig({ maxLogDays: v }))

  // The core moves to the service once it works; until then the service row offers to set it up
  const switchToService = async (): Promise<void> => {
    await patchAppConfig({ corePermissionMode: 'service' })
    // Autorun moves from the elevated task to the Run key
    if (isWin && (await checkAutoRun())) await enableAutoRun()
    const status = await serviceStatus().catch(() => 'unknown' as const)
    await mutateService(status, { revalidate: false })
    if (status === 'running') await restartCore()
    // points at the row whose action is needed next
    else goToSetting('core', 'service')
  }

  // A core running without the service, e.g. before it was set up, moves to it
  const afterServiceChange = async (): Promise<void> => {
    if (corePermissionMode !== 'service') return
    if ((await serviceStatus().catch(() => undefined)) === 'running') await restartCore()
  }

  const onPermissionModeChange = async (mode: 'elevated' | 'service'): Promise<void> => {
    try {
      if (!isWin) {
        if (mode === 'service') {
          await switchToService()
        } else {
          await patchAppConfig({ corePermissionMode: mode })
          await restartCore()
        }
        return
      }
      if (mode === 'elevated') setDialog('grant')
      else if (await checkElevateTask()) setDialog('ungrant')
      else await switchToService()
    } catch (e) {
      toast.error(`${e}`)
    }
  }

  const ungrantButtons: ConfirmButton[] = [
    { key: 'cancel', text: t('common.cancel'), variant: 'ghost', onPress: () => {} },
    {
      key: 'confirm',
      text: t('settings.core.ungrantNoRestart'),
      variant: 'destructive',
      onPress: async () => {
        try {
          await deleteElevateTask()
          await mutateTask()
          await switchToService()
        } catch (e) {
          toast.error(`${e}`)
        }
      }
    },
    {
      key: 'cancel-and-restart',
      text: t('settings.core.ungrantAndRestart'),
      variant: 'destructive',
      onPress: async () => {
        try {
          await deleteElevateTask()
          await patchAppConfig({ corePermissionMode: 'service' })
          if (await checkAutoRun()) await enableAutoRun()
          await relaunchApp()
        } catch (e) {
          toast.error(`${e}`)
        }
      }
    }
  ]

  const logLevelLabel = (level?: LogLevel): string =>
    level ? t(`settings.core.logLevels.${level}`) : ''

  return (
    <Section title={t('settings.core.title')}>
      <Group title={t('settings.core.build')}>
        <Row
          id="core"
          label="meow-rs"
          description={t('settings.core.bundled')}
          control={
            <span className="select-text text-sm tabular-nums">
              {t('settings.core.version', {
                version: version?.version?.replace(/^v/, '') || meow.version
              })}
            </span>
          }
        />
      </Group>

      <Group title={t('settings.core.rights')}>
        <Row
          id="perm-mode"
          label={t('settings.core.howToRun')}
          description={
            !isWin && corePermissionMode !== 'service' && t('settings.core.serviceRequired')
          }
          control={
            <Segmented
              ariaLabel={t('settings.core.howToRun')}
              value={corePermissionMode}
              onChange={onPermissionModeChange}
              options={[
                {
                  value: 'elevated',
                  label: isWin ? t('settings.core.taskScheduler') : t('settings.core.standard')
                },
                {
                  value: 'service',
                  label: t('settings.core.serviceShort'),
                  disabled: portable,
                  hint: portable ? t('settings.core.servicePortable') : undefined
                }
              ]}
            />
          }
        />
        {corePermissionMode === 'service' ? (
          <ServiceRow
            status={service}
            onStatus={(status) => mutateService(status, { revalidate: false })}
            afterChange={afterServiceChange}
          />
        ) : isWin ? (
          <TaskRow created={taskCreated} onChange={mutateTask} />
        ) : null}
      </Group>

      <Group title={t('settings.core.logs')}>
        <Row
          id="log-level"
          label={t('settings.core.logLevel')}
          badges={logLevelInfo?.fromProfile && <ProfileBadge />}
          description={
            logLevelInfo &&
            !logLevelInfo.fromProfile &&
            logLevelInfo.profileValue !== undefined && (
              <InlineLink
                onClick={async () => {
                  await patchAppConfig({ customLogLevel: false })
                  try {
                    await mihomoApplyLogLevel()
                  } catch (e) {
                    toast.error(`${e}`)
                  }
                  await mutateLogLevel()
                }}
              >
                {t('settings.common.backToProfile', {
                  value: logLevelLabel(logLevelInfo.profileValue)
                })}
              </InlineLink>
            )
          }
          control={
            <Select
              value={logLevel}
              onValueChange={async (v) => {
                // a picked level becomes the user's choice and stops following the profile
                if (!customLogLevel) await patchAppConfig({ customLogLevel: true })
                await patchControledMihomoConfig({ 'log-level': v as LogLevel })
                await mutateLogLevel()
              }}
            >
              <SelectTrigger size="sm" className="w-44" aria-label={t('settings.core.logLevel')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {LOG_LEVELS.map((level) => (
                  <SelectItem key={level} value={level}>
                    {logLevelLabel(level)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
        <Row
          id="log-days"
          label={t('settings.core.keepLogs')}
          error={logDays.error}
          control={
            <NumberInput
              field={logDays}
              unit={t('settings.common.days', { count: maxLogDays })}
              ariaLabel={t('settings.core.keepLogs')}
            />
          }
        />
      </Group>

      <Group title={t('settings.core.behavior')}>
        <SwitchRow
          id="ipv6"
          label="IPv6"
          checked={ipv6}
          onChange={(v) => patchControledMihomoConfig({ ipv6: v })}
        />
        <SwitchRow
          id="work-dir"
          label={t('settings.core.workDir')}
          description={t('settings.core.workDirHint')}
          checked={diffWorkDir}
          onChange={(v) => patchAppConfig({ diffWorkDir: v })}
        />
      </Group>

      {dialog === 'grant' && (
        <ConfirmModal
          onChange={(open) => !open && setDialog(null)}
          title={t('settings.core.grantTitle')}
          description={t('settings.core.grantDescription')}
          buttons={[
            { key: 'cancel', text: t('common.cancel'), variant: 'ghost', onPress: () => {} },
            {
              key: 'quit',
              text: t('settings.core.grantConfirm'),
              onPress: async () => {
                await patchAppConfig({
                  corePermissionMode: 'elevated',
                  // Asking for the task schedule again overrides an earlier refusal to elevate
                  elevationDeclined: false
                })
                await notDialogQuit()
              }
            }
          ]}
        />
      )}
      {dialog === 'ungrant' && (
        <ConfirmModal
          onChange={(open) => !open && setDialog(null)}
          title={t('settings.core.ungrantTitle')}
          description={t('settings.core.ungrantDescription')}
          buttons={ungrantButtons}
        />
      )}
    </Section>
  )
}

export default CoreSection
