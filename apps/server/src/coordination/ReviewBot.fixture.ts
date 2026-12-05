// A Claude code review workflow as the bot repos call it, for tests.
export const BOT_WORKFLOW = `name: Claude code review
on:
  workflow_call:
    inputs:
      skills-from-checkout:
        type: boolean
        default: false
jobs:
  claude-code-review:
    runs-on: ubuntu-latest
    env:
      REVIEW_PROMPT: |
        Review the changes in pull request #\${{ github.event.pull_request.number }}
        of \${{ github.repository }}.

        Then read the diff, which \`gh pr diff\` prints, and judge it. Judge all of it
        against the base branch on every run, not only the commits since an
        earlier review, unless a later commit brought back a problem an earlier one fixed.

        Judge the prose too: the title, its description, and
        every commit message on it, which
        \`gh pr view --json title,body,commits\` prints, and every comment and
        document the diff changes. A finding on a commit message has no line, so it goes in the summary
        comment.

        Post each finding as an inline comment on the line it is about.
        Close with one summary comment listing what you found, or saying
        that you found nothing.
      REVIEW_CLAUDE_ARGUMENTS: |
        --model claude-opus-5-5
        --allowedTools "Bash(gh pr diff:*),Bash(git diff:*)"
        --disallowedTools "Edit,Write,Bash(git add:*)"
    steps:
      - uses: actions/checkout@v7
      - name: Install dependencies
        if: hashFiles('package-lock.json') != ''
        run: npm ci --ignore-scripts
      - id: skills
        uses: acme/shared-skills/.github/actions/skills-source@main
      - run: |
          mkdir -p .agents .claude
          cp -R "$SOURCE" .agents/skills
          rm -r .agents/skills/service-development
      - uses: anthropics/claude-code-action@abc
        with:
          prompt: \${{ env.REVIEW_PROMPT }}
          claude_args: \${{ env.REVIEW_CLAUDE_ARGUMENTS }}
`;
