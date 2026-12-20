export type CsvProblem = 'encoding' | 'unterminated' | 'rows' | 'columns'

/** A file that cannot be read. The message is for people; `problem` lets the web app say it in their language. */
export class CsvError extends Error {
  readonly problem: CsvProblem
  constructor(problem: CsvProblem, message: string) {
    super(message)
    this.name = 'CsvError'
    this.problem = problem
  }
}
