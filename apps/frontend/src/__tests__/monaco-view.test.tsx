import type { ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MonacoView } from "@/features/editor/MonacoView";
import { resetSetting, setSetting } from "@/lib/settings";
import { useApp, type OpenFile } from "@/lib/store";

type MockEditorProps = {
  className?: string;
  height?: number | string;
  width?: number | string;
  loading?: ReactNode;
  options?: Record<string, unknown>;
  wrapperProps?: Record<string, unknown>;
};

const mockEditorState = vi.hoisted(() => ({
  calls: [] as MockEditorProps[],
}));

vi.mock("@monaco-editor/react", async () => {
  const React = await import("react");

  return {
    default: (props: MockEditorProps) => {
      mockEditorState.calls.push(props);
      return React.createElement("div", { "data-testid": "mock-monaco-editor" }, props.loading);
    },
  };
});

const file: OpenFile = {
  path: "/src/App.tsx",
  name: "App.tsx",
  language: "typescript",
  content: "export function App() {\n  return null;\n}\n",
  dirty: false,
};

describe("MonacoView", () => {
  beforeEach(() => {
    mockEditorState.calls = [];
  });

  afterEach(() => {
    resetSetting("user", "editor.fontSize");
    useApp.getState().applyEffectiveSettings();
  });

  it("pins Monaco and its loading preview to the full editor surface", async () => {
    render(<MonacoView file={file} />);

    expect(await screen.findByTestId("mock-monaco-editor")).toBeInTheDocument();

    const props = mockEditorState.calls.at(-1);
    expect(props).toMatchObject({
      className: "h-full min-h-0 w-full min-w-0",
      height: "100%",
      width: "100%",
      wrapperProps: {
        className: "h-full min-h-0 w-full min-w-0 overflow-hidden",
      },
    });
    expect(props?.options).toMatchObject({
      automaticLayout: true,
      lineNumbers: "on",
      glyphMargin: true,
      minimap: { enabled: false },
    });

    const fallback = screen.getByTestId("editor-fallback");
    expect(fallback).toHaveClass("h-full", "w-full", "min-w-full", "overflow-auto");
    expect(fallback).toHaveTextContent("1");
    expect(fallback).toHaveTextContent("export function App()");
  });

  /**
   * The `editor.fontSize` registry entry, proven to reach Monaco — ui-rebuild UR4.8 (task 6.6).
   *
   * This setting had a control on the Settings page, a durable value, and no reader: `editorOptions`
   * passed a literal `13`. So the assertion is deliberately end-to-end — `setSetting` through the
   * store's `applyEffectiveSettings` to the prop Monaco is constructed with — because every hop in
   * between existed while the feature did not.
   */
  it("hands Monaco the editor.fontSize setting rather than a literal (UR4.8)", async () => {
    setSetting("user", "editor.fontSize", 21);
    useApp.getState().applyEffectiveSettings();

    render(<MonacoView file={file} />);
    expect(await screen.findByTestId("mock-monaco-editor")).toBeInTheDocument();

    // 21 is not the registry default, so a reader that resolved nothing cannot produce it.
    expect(mockEditorState.calls.at(-1)?.options).toMatchObject({ fontSize: 21 });
  });
});
