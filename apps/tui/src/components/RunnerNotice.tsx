import { Box, Text } from "ink";

/** Shown once in runner mode: the board is shared, the work product stays here. */
export function RunnerNotice({ server, sandbox }: { server: string; sandbox: string }) {
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1} marginBottom={1}>
      <Text color="yellow">Agents run on this machine</Text>
      <Text color="gray">
        {server} tracks the board, so your team sees cards, run status, and transcripts. These stay local:
      </Text>
      <Text color="gray">- Code the agents write lands in checkouts here and is not pushed for you</Text>
      <Text color="gray">- Your repository paths and agent API keys never reach the server</Text>
      <Text color="gray">- Runs queued for this machine wait until it is online again</Text>
      <Text color="gray">Sandboxes: {sandbox}. Push a branch or open a pull request to share the work.</Text>
    </Box>
  );
}
