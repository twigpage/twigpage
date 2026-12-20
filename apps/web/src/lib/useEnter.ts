import { useEffect, useState } from 'react'

/**
 * Enter in a field whose results are loaded while typing. It acts on the results of what is typed. If they are still on
 * their way, it waits for them: until then the list shows the results of fewer letters, and ignoring the key would be a
 * surprise too. Typing on takes the key back. Who has chosen a result with the arrow keys or the mouse means that one,
 * so it does not wait.
 *
 * `typed` is the text in the field, `ready` says whether the list belongs to it, `act` uses the list.
 */
export function useEnter(typed: string, ready: boolean, act: () => void) {
  const [chosenFor, setChosenFor] = useState<string | null>(null)
  const [waitingFor, setWaitingFor] = useState<string | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `act` is a new function each time; the results decide
  useEffect(() => {
    if (waitingFor === null) return
    if (waitingFor !== typed) setWaitingFor(null)
    else if (ready) {
      setWaitingFor(null)
      act()
    }
  }, [waitingFor, typed, ready])
  return {
    press: () => {
      if (ready || chosenFor === typed) act()
      else setWaitingFor(typed)
    },
    /** To be called when somebody goes to a result of the list. */
    choose: () => setChosenFor(typed),
    waiting: waitingFor !== null,
  }
}
