import React, { useState } from 'react'
import useSWR from 'swr'
import { toast } from 'sonner'
import SettingCard from '@renderer/components/base/base-setting-card'
import SettingItem from '@renderer/components/base/base-setting-item'
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { Switch } from '@renderer/components/ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { useControledMihomoConfig } from '@renderer/hooks/use-controled-mihomo-config'
import { getEffectiveGeo, mihomoHotReloadConfig } from '@renderer/utils/ipc'
import { useTranslation } from 'react-i18next'
import { RotateCcw } from 'lucide-react'

const GeoData: React.FC = () => {
  const { t } = useTranslation()
  const { appConfig, patchAppConfig } = useAppConfig()
  const { customGeo = [] } = appConfig || {}
  const { patchControledMihomoConfig } = useControledMihomoConfig()
  const { data: geo, mutate: mutateGeo } = useSWR('getEffectiveGeo', getEffectiveGeo)

  // A field without a pending edit shows the current effective value.
  const [urlInputs, setUrlInputs] = useState<Partial<Record<MihomoGeoUrlKey, string>>>({})
  const [intervalInput, setIntervalInput] = useState<string>()

  const urlInput = (key: MihomoGeoUrlKey): string => urlInputs[key] ?? geo?.[key].value ?? ''
  const clearUrlInput = (key: MihomoGeoUrlKey): void => {
    setUrlInputs((inputs) => {
      const next = { ...inputs }
      delete next[key]
      return next
    })
  }
  const interval = intervalInput ?? (geo?.['geo-update-interval'].value ?? 24).toString()

  // The running core reads the geo settings only when it loads the config
  const reload = async (): Promise<void> => {
    try {
      await mihomoHotReloadConfig()
    } catch (e) {
      toast.error(`${e}`)
    }
    await mutateGeo()
  }

  // A set value becomes the user's choice and stops following the profile
  const onGeoChange = async (key: MihomoGeoKey, patch: Partial<MihomoConfig>): Promise<void> => {
    if (!customGeo.includes(key)) {
      await patchAppConfig({ customGeo: [...customGeo, key] })
    }
    await patchControledMihomoConfig(patch)
    await reload()
  }

  const onGeoReset = async (key: MihomoGeoKey): Promise<void> => {
    await patchAppConfig({ customGeo: customGeo.filter((k) => k !== key) })
    await reload()
  }

  const renderTitle = (key: MihomoGeoKey, title: string): React.ReactNode => (
    <>
      {title}
      {geo?.[key].fromProfile && (
        <span className="ml-2 text-xs text-muted-foreground">{t('resources.fromProfile')}</span>
      )}
    </>
  )

  const formatValue = (key: MihomoGeoKey, value: unknown): string => {
    if (key === 'geo-auto-update') return value ? t('resources.valueOn') : t('resources.valueOff')
    return String(value)
  }

  const renderReset = (key: MihomoGeoKey, onReset?: () => void): React.ReactNode => {
    const info = geo?.[key]
    if (!info || info.fromProfile || info.profileValue === undefined) return null
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            size="icon-sm"
            variant="ghost"
            onClick={async () => {
              await onGeoReset(key)
              onReset?.()
            }}
          >
            <RotateCcw className="text-lg" />
          </Button>
        </TooltipTrigger>
        <TooltipContent className="max-w-md break-all">
          {t('resources.useProfileValue', { value: formatValue(key, info.profileValue) })}
        </TooltipContent>
      </Tooltip>
    )
  }

  const renderUrlItem = (key: MihomoGeoUrlKey, title: string): React.ReactNode => {
    const value = urlInput(key)
    return (
      <SettingItem
        title={renderTitle(key, title)}
        actions={renderReset(key, () => clearUrlInput(key))}
        divider
      >
        <div className="flex w-[70%]">
          {geo && value !== geo[key].value && (
            <Button
              size="sm"
              className="mr-2"
              onClick={async () => {
                await onGeoChange(key, { 'geox-url': { [key]: value } })
                clearUrlInput(key)
              }}
            >
              {t('common.confirm')}
            </Button>
          )}
          <Input
            className="h-8"
            value={value}
            onChange={(event) =>
              setUrlInputs((inputs) => ({ ...inputs, [key]: event.target.value }))
            }
          />
        </div>
      </SettingItem>
    )
  }

  const geoAutoUpdate = geo?.['geo-auto-update'].value ?? false

  return (
    <SettingCard>
      {renderUrlItem('geosite', t('resources.geositeDatabase'))}
      {renderUrlItem('mmdb', t('resources.mmdbDatabase'))}
      {renderUrlItem('asn', t('resources.asnDatabase'))}
      <SettingItem
        title={renderTitle('geo-auto-update', t('resources.autoUpdateGeoData'))}
        actions={renderReset('geo-auto-update')}
        divider={geoAutoUpdate}
      >
        <Switch
          checked={geoAutoUpdate}
          onCheckedChange={(value) => {
            onGeoChange('geo-auto-update', { 'geo-auto-update': value })
          }}
        />
      </SettingItem>
      {geoAutoUpdate && (
        <SettingItem
          title={renderTitle('geo-update-interval', t('resources.updateInterval'))}
          actions={renderReset('geo-update-interval', () => setIntervalInput(undefined))}
        >
          <Input
            type="number"
            className="w-25 h-8"
            value={interval}
            onChange={(event) => setIntervalInput(event.target.value)}
            onBlur={async () => {
              const value = parseInt(interval)
              if (!isNaN(value) && value > 0 && value !== geo?.['geo-update-interval'].value) {
                await onGeoChange('geo-update-interval', { 'geo-update-interval': value })
              }
              setIntervalInput(undefined)
            }}
          />
        </SettingItem>
      )}
    </SettingCard>
  )
}

export default GeoData
