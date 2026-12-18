
/** Resolve an action from a click inside the modal. */
export function modalActionFromTarget(
  initialTarget: EventTarget | null,
  boundary: HTMLElement,
): string | null {
  let target = initialTarget instanceof Element ? initialTarget : null;

  while (target && target !== boundary) {
    const action = target.getAttribute("data-modal-action");

    if (action && !target.matches(":disabled")) {
      return action;
    }

    if (target.hasAttribute("data-modal-surface")) {
      return null;
    }

    target = target.parentElement;
  }

  return null;
}

