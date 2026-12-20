import { Alert, Text } from '@mantine/core'
import { RefreshCw } from 'lucide-react'
import { useTranslation } from 'react-i18next'

/**
 * Says in a dialog that somebody else has saved something since it was opened. The dialog shows the new state with the
 * person's own changes, which are not saved yet (unless there are none: `own`). `lost` names the ones that have no place
 * in it any more.
 */
export function ChangedMeanwhile({ text, own = true, lost = [] }: { text?: string; own?: boolean; lost?: string[] }) {
  const { t } = useTranslation()
  return (
    <Alert
      variant="light"
      color="yellow"
      icon={<RefreshCw size={16} />}
      py={8}
      role="alert"
      data-testid="changed-meanwhile"
    >
      <Text fz="sm">{text ?? t(own ? 'errors.changedMeanwhile' : 'errors.changedMeanwhileOnly')}</Text>
      {lost.length > 0 && (
        <Text fz="sm" mt={4} data-testid="changes-lost">
          {t('errors.changesLost', { names: lost.join(', ') })}
        </Text>
      )}
    </Alert>
  )
}
