# Pipelex n8n Community Node

Execute Pipelex AI pipelines directly in your n8n workflows.

## Prerequisites

**⚠️ Important:** You must understand Pipelex before using this node!

- 📚 **[Read the Pipelex Documentation](https://docs.pipelex.com/)** first
- 🚀 **[Try the Quick Start Guide](https://docs.pipelex.com/pages/quick-start/)**
- 🍳 **[Explore the Cookbook Examples](https://github.com/Pipelex/pipelex-cookbook)**

## What You'll Need

1. **Access to a Pipelex API**
   - Hosted Pipelex platform at `https://api.pipelex.com` (default) — run access is gated for now; join the [waitlist](https://go.pipelex.com/waitlist)
   - Or your own server exposing the platform run surface (self-hosting guide in the works)

## Installation

Here is some n8n documentation about [installing community nodes](https://docs.n8n.io/integrations/community-nodes/installation/).

## Quick Start

1. **Get API access** — the node defaults to the hosted Pipelex platform at `https://api.pipelex.com`. Run access there is gated for now, per account rather than per key — create a key at [app.pipelex.com](https://app.pipelex.com/) and join the [waitlist](https://go.pipelex.com/waitlist). You can also point the Base URL at your own server that exposes the platform run surface (a self-hosting guide is in the works).

2. **Add credentials in n8n**:
   - Node → **Credential to connect with** → **Create New**
   - Set **Base URL** (defaults to `https://api.pipelex.com`; point it at your own server if you self-host)
   - Paste your **Bearer Token**

3. **Configure the node**:
   - Pick an **Operation**: `Start & Wait for Result` (default — starts a run and polls internally until the result is ready), `Start Pipeline` (starts a run and returns its `pipeline_run_id` immediately), `Poll & Get Result` (waits for an already-started run by `pipeline_run_id`), or `Get Run Result` (one-shot, non-blocking fetch by `pipeline_run_id`)
   - Provide a `Pipe Code`, inline `MTHDS Bundles`, or a stored `Method ID`
   - Set `Inputs` as a JSON object matching your pipeline's expected inputs
   - Feed a file from an earlier node (a Gmail attachment, a Drive download, a voice memo) into a `Document`, `Image` or `Audio` input with `Binary Inputs` — see [Files from earlier nodes](./usage.md#files-from-earlier-nodes-binary-inputs)
   - Generated audio, such as a method's speech, arrives as binary data on the item — see [Audio arrives as binary data](./usage.md#audio-arrives-as-binary-data)
   - To read your organization's files instead of running a method, set **Resource** to **File**: `Get Many` lists them and `Download` fetches one by its name or ID — see [Team Files](./team-files.md)

4. **Copy paste an example from the [Examples](./examples.md) page**

## Learn more on usage

See [Usage Guide](./usage.md) for detailed parameter descriptions and examples.

## Examples

See [Examples](./examples.md) for real-world workflow examples.

## Need Help?

- 💬 [Discord Community](https://go.pipelex.com/discord)
- 📖 [Main Documentation](https://docs.pipelex.com/)
- 🐛 [Report Issues](https://github.com/pipelex/n8n-nodes-pipelex/issues)

