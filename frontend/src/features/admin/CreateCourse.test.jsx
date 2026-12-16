import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

const create = { mutate: vi.fn(), isPending: false }
const navigate = vi.fn()

vi.mock("@/services/queries", () => ({
  useAdminInstructors: () => ({ data: [{ user_email: "ada@x.com", first_name: "ada", last_name: "lovelace" }] }),
  useCreateCourse: () => create,
}))
vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    useNavigate: () => navigate,
    // The modal renders <UnsavedChangesPrompt>, whose useBlocker needs a data
    // router. Bare render — stub the blocker as never-blocking; the guard's own
    // behaviour is covered in UnsavedChangesPrompt.test.jsx.
    useBlocker: () => ({ state: "unblocked", proceed: vi.fn(), reset: vi.fn() }),
  }
})

import { CreateCourse, generateAccessCode, parseCourseCode } from "./CreateCourse"

beforeEach(() => {
  create.mutate.mockClear()
  navigate.mockClear()
})

describe("generateAccessCode", () => {
  it("produces a XXXX-XXXX-XXXX-XXXX code", () => {
    expect(generateAccessCode()).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/)
  })

  it("draws from the browser CSPRNG, never Math.random", () => {
    const csprng = vi.spyOn(crypto, "getRandomValues")
    const weak = vi.spyOn(Math, "random")
    generateAccessCode()
    expect(csprng).toHaveBeenCalled()
    expect(weak).not.toHaveBeenCalled()
    csprng.mockRestore()
    weak.mockRestore()
  })

  it("only keeps bytes below 252, so every character is equally likely", () => {
    // 251 -> index 251 % 36 = 35 ("9"); 252..255 must be skipped.
    const spy = vi.spyOn(crypto, "getRandomValues").mockImplementation((arr) => {
      arr.fill(255)
      arr.fill(251, 16)
      return arr
    })
    expect(generateAccessCode()).toBe("9999-9999-9999-9999")
    spy.mockRestore()
  })

  it("produces distinct codes using every character", () => {
    const codes = Array.from({ length: 2000 }, () => generateAccessCode())
    expect(new Set(codes).size).toBe(codes.length)
    expect(new Set(codes.join("").replace(/-/g, "")).size).toBe(36)
  })
})

describe("parseCourseCode", () => {
  it("splits a 'DEPT NUMBER' code (last token = number)", () => {
    expect(parseCourseCode("GEOG 210")).toEqual({ department: "GEOG", number: "210" })
    expect(parseCourseCode("GEOG_V 412")).toEqual({ department: "GEOG_V", number: "412" })
    expect(parseCourseCode("GEOG")).toEqual({ department: "GEOG", number: "" })
  })
})

describe("CreateCourse", () => {
  it("hovers the Add course button to #2E0666 (primary-dark)", () => {
    render(<CreateCourse />)
    expect(screen.getByRole("button", { name: "Add course" })).toHaveClass("hover:bg-primary-dark")
  })

  it("darkens the copy access code button to #2E0666 (primary-dark) on hover", () => {
    render(<CreateCourse />)
    expect(screen.getByRole("button", { name: "Copy access code" })).toHaveClass("hover:text-primary-dark")
  })

  it("disables Add course until code, title, and term are all provided", async () => {
    render(<CreateCourse />)
    expect(screen.getByRole("button", { name: "Add course" })).toBeDisabled()
    await userEvent.type(screen.getByLabelText(/Course code/), "GEOG 250")
    await userEvent.type(screen.getByLabelText(/Course title/), "Intro Geography")
    // Term is required too — the button stays disabled until a term is picked.
    expect(screen.getByRole("button", { name: "Add course" })).toBeDisabled()
    await userEvent.click(screen.getByRole("combobox", { name: "Term" }))
    await userEvent.click(await screen.findByRole("option", { name: "2026 Winter Term 2" }))
    expect(screen.getByRole("button", { name: "Add course" })).toBeEnabled()
  })

  it("regenerates the access code on demand", async () => {
    render(<CreateCourse />)
    const codeEl = screen.getByText(/^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/)
    const before = codeEl.textContent
    // regenerate until it differs (astronomically unlikely to repeat, but guard the flake)
    await userEvent.click(screen.getByRole("button", { name: "Generate new code" }))
    await waitFor(() =>
      expect(screen.getByText(/^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/).textContent).not.toBe(
        before
      )
    )
  })

  it("creates the course (code parsed to dept+number) with the term, access code + instructors", async () => {
    render(<CreateCourse />)
    await userEvent.type(screen.getByLabelText(/Course code/), "GEOG 250")
    await userEvent.type(screen.getByLabelText(/Course title/), "Intro Geography")
    await userEvent.click(screen.getByRole("combobox", { name: "Term" }))
    await userEvent.click(await screen.findByRole("option", { name: "2026 Winter Term 2" }))
    // Instructors is a multi-select (staged): open it, tick Ada, then Apply to
    // commit the selection (Apply closes the popover).
    await userEvent.click(screen.getByRole("button", { name: "Instructors" }))
    await userEvent.click(await screen.findByRole("checkbox", { name: "Lovelace, Ada" }))
    await userEvent.click(screen.getByRole("button", { name: "Apply" }))
    await userEvent.click(screen.getByRole("button", { name: "Add course" }))

    await waitFor(() => expect(create.mutate).toHaveBeenCalled())
    const [payload] = create.mutate.mock.calls[0]
    expect(payload).toMatchObject({
      courseName: "Intro Geography",
      department: "GEOG",
      number: "250",
      term: "2026 Winter Term 2",
      active: true,
      instructorEmails: ["ada@x.com"],
    })
    expect(payload.accessCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/)
  })

  it("sends the optional Section field in the create payload when filled", async () => {
    render(<CreateCourse />)
    await userEvent.type(screen.getByLabelText(/Course code/), "GEOG 250")
    await userEvent.type(screen.getByLabelText(/Course title/), "Intro Geography")
    await userEvent.click(screen.getByRole("combobox", { name: "Term" }))
    await userEvent.click(await screen.findByRole("option", { name: "2026 Winter Term 2" }))
    await userEvent.type(screen.getByLabelText("Section"), "001")
    await userEvent.click(screen.getByRole("button", { name: "Add course" }))

    await waitFor(() => expect(create.mutate).toHaveBeenCalled())
    const [payload] = create.mutate.mock.calls[0]
    expect(payload.section).toBe("001")
  })

  it("shows an inline error when course creation fails, keeping the form", async () => {
    create.isError = true
    create.error = { status: 500 }
    render(<CreateCourse />)
    await userEvent.type(screen.getByLabelText(/Course title/), "Intro Geography")
    expect(screen.getByRole("alert")).toHaveTextContent(/on our end/i)
    expect(screen.getByLabelText(/Course title/)).toHaveValue("Intro Geography")
    create.isError = false
    create.error = null
  })

  it("shows the identity-conflict message on a 409", async () => {
    create.isError = true
    create.error = { status: 409 }
    render(<CreateCourse />)
    expect(screen.getByRole("alert")).toHaveTextContent(/already exists/i)
    create.isError = false
    create.error = null
  })
})
