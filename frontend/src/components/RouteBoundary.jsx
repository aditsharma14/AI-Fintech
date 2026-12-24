// Keeps a page that fails to load or to draw from blanking the whole screen: says what happened and offers a reload.
import { Component } from 'react';

/** What a person sees instead of a white screen. */
/** @param {{ reload: () => void }} props */
export function LoadFailed({ reload }) {
  return (
    <div role="alert" className="rounded border border-line bg-warn-bg p-4 text-sm">
      <p className="mb-2 font-semibold">This page could not load.</p>
      <p className="mb-3">
        The connection may have dropped, or the app was updated while this page was open. Nothing
        you did was lost on the server.
      </p>
      <button
        type="button"
        className="rounded border border-line px-3 py-1.5 underline"
        onClick={reload}
      >
        Reload
      </button>
    </div>
  );
}

/** @extends {Component<{ children: import('react').ReactNode, reload?: () => void }, { failed: boolean }>} */
export class RouteBoundary extends Component {
  /** @param {{ children: import('react').ReactNode, reload?: () => void }} props */
  constructor(props) {
    super(props);
    this.state = { failed: false };
  }

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? (
      <LoadFailed reload={this.props.reload ?? (() => window.location.reload())} />
    ) : (
      this.props.children
    );
  }
}
