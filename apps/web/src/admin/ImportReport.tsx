import { Anchor, Badge, Group, Text } from '@mantine/core'
import type { ImportRun } from '@twigpage/schema/api'
import { ExternalLink } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { pagePath } from '../lib/page-url.ts'

const COUNTS = ['pages', 'databases', 'rows', 'blocks', 'files', 'relations'] as const

/** The steps an import reports, in the words of the server. */
const STEPS: Record<string, string> = {
  Waiting: 'waiting',
  'Reading the page tree': 'structure',
  'Importing databases': 'databases',
  'Importing page content and files': 'content',
  'Converting links': 'links',
  'Linking database rows': 'relations',
  Finishing: 'finish',
  Done: 'done',
}

type Problem = ImportRun['problems'][number]

/** Addresses come from the source. Only web addresses become links. */
const webAddress = (url: string | null) => (url && /^https?:\/\//i.test(url) ? url : null)

/** What an import brought, and what it could not carry over as it was. */
export function ImportReport({ run, open }: { run: ImportRun; open: boolean }) {
  const { t, i18n } = useTranslation()
  const number = new Intl.NumberFormat(i18n.language)
  const step = STEPS[run.step]
  const active = run.status === 'queued' || run.status === 'running'
  const total = run.problems.reduce((sum, problem) => sum + problem.count, 0)
  return (
    <>
      {active && (
        <Text fz="sm" mt={4} role="status">
          {t('admin.importStep')}: {step ? t(`admin.importSteps.${step}`) : run.step}
        </Text>
      )}
      <ul className="tp-import-counts" data-testid="import-counts">
        {COUNTS.map((kind) => (
          <li key={kind}>
            <strong>{number.format(run.counts[kind])}</strong>{' '}
            {t(`admin.importCounts.${kind}`, { count: run.counts[kind] })}
          </li>
        ))}
      </ul>
      {run.error && (
        <Text fz="sm" c="red" mt={4}>
          {run.error}
        </Text>
      )}
      {total > 0 && (
        <details className="tp-import-problems" open={open} data-testid="import-problems">
          <summary>
            <Text component="span" fz="sm" fw={500}>
              {t('admin.importProblems')} ({number.format(total)})
            </Text>
          </summary>
          <Text fz="xs" c="dimmed" mt={4} mb={8}>
            {t('admin.importProblemsHint')}
          </Text>
          {run.problems.map((problem) => (
            <ProblemKind key={problem.kind} problem={problem} />
          ))}
        </details>
      )}
    </>
  )
}

function ProblemKind({ problem }: { problem: Problem }) {
  const { t, i18n } = useTranslation()
  // An importer that is newer than the app may know more kinds. The code is then better than nothing.
  const sentence = t(`admin.importProblemKinds.${problem.kind}`, {
    defaultValue: t('admin.importProblemUnknown', { kind: problem.kind }),
  })
  return (
    <details data-testid="import-problem" data-kind={problem.kind}>
      <summary>
        <Text component="span" fz="sm">
          {sentence}
        </Text>{' '}
        <Badge component="span" size="sm" variant="light" color="gray">
          {new Intl.NumberFormat(i18n.language).format(problem.count)}
        </Badge>
      </summary>
      <ul className="tp-import-examples">
        {problem.examples.map((example, index) => {
          const source = webAddress(example.sourceUrl)
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: examples have no id, and the list only grows at its end
            <li key={index}>
              <span>{example.text}</span>
              {(example.pageId || source) && (
                <Group component="span" gap="sm" display="inline-flex" ml="xs">
                  {example.pageId && (
                    <Anchor component={Link} to={pagePath(example.pageId, null)} fz="xs">
                      {t('admin.importOpenPage')}
                    </Anchor>
                  )}
                  {source && (
                    <Anchor href={source} target="_blank" rel="noopener noreferrer" fz="xs">
                      {t('admin.importOpenSource')} <ExternalLink size={11} aria-hidden />
                    </Anchor>
                  )}
                </Group>
              )}
            </li>
          )
        })}
      </ul>
      {problem.count > problem.examples.length && (
        <Text fz="xs" c="dimmed" pl={18} pb={4}>
          {t('admin.importMoreExamples', { shown: problem.examples.length, count: problem.count })}
        </Text>
      )}
    </details>
  )
}
