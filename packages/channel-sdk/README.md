# @nodstep/channel-sdk

The interface a Nodstep chat channel implements: what Nodstep needs from a
chat app to let people start jobs, answer questions and decide approvals
there. Slack, built into Nodstep, is written against it too.

It is not published to npm. Each Nodstep release carries it as
`nodstep-channel-sdk-<version>.tgz`; install it from the release's address,
for the Nodstep version your channel is built for:

```sh
npm install --save-dev https://github.com/nodstep/nodstep/releases/download/v<version>/nodstep-channel-sdk-<version>.tgz
```

A channel package is a folder named by the channel's id, holding a
`channel.json` and one self-contained ES module (bundle everything it
needs into it):

```json
{ "id": "example-chat", "version": "1.0.0", "nodstep": "<version>", "entry": "channel.js" }
```

`nodstep` is the version of this package the channel was built with.

A channel runs inside the Nodstep server with the server's full rights. This
interface is the contract it is written against, not a sandbox: install only
channels whose authors you trust as much as Nodstep's own.

How to write, build and install a channel: [Writing a chat channel](../../docs/writing-a-chat-channel.md).
