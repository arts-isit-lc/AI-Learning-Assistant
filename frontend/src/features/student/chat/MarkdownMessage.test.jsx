import { describe, it, expect } from "vitest"
import { render, screen } from "@testing-library/react"
import { MarkdownMessage, escapeCurrencyDollars } from "./MarkdownMessage"

describe("escapeCurrencyDollars", () => {
  it("escapes currency-style dollars so they don't become math", () => {
    expect(escapeCurrencyDollars("It costs $18 versus $42.")).toBe(
      "It costs \\$18 versus \\$42."
    )
  })

  it("leaves real inline/display math untouched", () => {
    expect(escapeCurrencyDollars("The value $x$ and $$y=1$$")).toBe(
      "The value $x$ and $$y=1$$"
    )
  })

  it("does not touch dollars inside code fences", () => {
    const input = "```sh\necho $1\n```"
    expect(escapeCurrencyDollars(input)).toBe(input)
  })

  it("is a no-op when there is no dollar sign", () => {
    expect(escapeCurrencyDollars("plain text")).toBe("plain text")
  })
})

describe("MarkdownMessage", () => {
  it("renders markdown emphasis", () => {
    render(<MarkdownMessage content="Hello **world**" />)
    expect(screen.getByText("world").tagName).toBe("STRONG")
  })
})

describe("MarkdownMessage images (security review L2)", () => {
  it("never renders an image from model output, keeping its alt text", () => {
    const { container } = render(
      <MarkdownMessage content={"See ![a diagram](https://attacker.example/x.png?q=secret) here"} />
    )
    expect(container.querySelector("img")).toBeNull()
    expect(container.innerHTML).not.toContain("attacker.example")
    expect(screen.getByText("a diagram")).toBeInTheDocument()
  })

  it("renders nothing for an image with no alt text", () => {
    const { container } = render(<MarkdownMessage content={"![](https://attacker.example/x.png)"} />)
    expect(container.querySelector("img")).toBeNull()
    expect(container.innerHTML).not.toContain("attacker.example")
  })
})

describe("MarkdownMessage math rendering", () => {
  // rehype-katex and remark-math are forced onto the app's KaTeX 0.18 by an
  // npm override (KaTeX < 0.18.2 has GHSA-238p-pmpm-9mq7; CLAUDE_HISTORY.md,
  // 2026-12-15). Rendering real math guards that override.
  it("renders inline and display math with KaTeX, without errors", () => {
    const { container } = render(
      // Display math is fenced: $$ on lines of its own (remark-math v6).
      <MarkdownMessage content={"Inline $x^2 + y^2$ and display:\n\n$$\n\\frac{a}{b} = \\sqrt{c}\n$$"} />
    )
    expect(container.querySelectorAll(".katex").length).toBe(2)
    expect(container.querySelector(".katex-display")).not.toBeNull()
    expect(container.querySelector(".katex-error")).toBeNull()
    // KaTeX's accessible MathML copy carries the source expression.
    expect(container.querySelector("annotation").textContent).toBe("x^2 + y^2")
  })

  it("leaves currency amounts as text", () => {
    const { container } = render(<MarkdownMessage content="It costs $18 versus $42." />)
    expect(container.querySelector(".katex")).toBeNull()
    expect(container.textContent).toContain("$18 versus $42")
  })
})
