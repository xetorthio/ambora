import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { usePreferencesStore } from '@/store/preferencesStore'
import { LANGUAGES, type Language, type Preferences } from '../../../shared/preferences'

function PreferenceRow({
  htmlFor,
  label,
  description,
  children,
}: {
  htmlFor: string
  label: string
  description: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="flex items-center justify-between gap-6">
      <div className="flex min-w-0 flex-col gap-1">
        <Label htmlFor={htmlFor}>{label}</Label>
        <p id={`${htmlFor}-description`} className="text-[13px] text-text-secondary">
          {description}
        </p>
      </div>
      {children}
    </div>
  )
}

/** The one place for app-wide settings. Add each new one as a `PreferenceRow`. */
export function PreferencesDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const language = usePreferencesStore((state) => state.language)
  const updatePreferences = usePreferencesStore((state) => state.updatePreferences)

  function update(patch: Partial<Preferences>): void {
    updatePreferences(patch).catch(() => toast.error(t('preferences.saveFailed')))
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[480px]">
        <DialogHeader>
          <DialogTitle>{t('preferences.title')}</DialogTitle>
          <DialogDescription>{t('preferences.description')}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-5">
          <PreferenceRow
            htmlFor="preference-language"
            label={t('preferences.language.label')}
            description={t('preferences.language.description')}
          >
            <select
              id="preference-language"
              aria-describedby="preference-language-description"
              value={language}
              className="h-9 shrink-0 rounded-sm border border-border bg-surface-2 px-2 text-[14px] text-text-primary focus-visible:outline-2 focus-visible:outline-accent"
              onChange={(event) => update({ language: event.target.value as Language })}
            >
              {LANGUAGES.map(({ code, name }) => (
                <option key={code} value={code} lang={code}>
                  {name}
                </option>
              ))}
            </select>
          </PreferenceRow>
        </div>
      </DialogContent>
    </Dialog>
  )
}
