# AnythingLLM

Create a workspace, upload a document and choose **Move to workspace** followed by **Save and embed**. Ask a question about the document. Open **Sources** below the answer to check the cited passages.

## Models and voices

Open **Model settings** to select the text and embedding models. In the workspace's **Vector database** settings, **Accuracy Optimized** also uses the configured reranker. To run it on your PC, select the BGE multilingual document reranking model in Nimi Home, then select that on-device model for **Text Rerank** in the app. Reindex documents when changing embedding spaces.

You can upload an audio recording as a document, read a reply aloud, or generate a picture with `/img`. Configure transcription, speech synthesis or image generation for the task you want. For read-aloud, select a voice offered by the configured speech model.

Use **Tools** to enable skills for `@agent`. Review the tool name and arguments before approving access to a database, an MCP server or another connected service. Scheduled tasks run while the desktop application and its Runtime session are available.

## Your data

The desktop app stores its SQLite database, chats, source files and generated files in the workspace directory inside its Nimi host profile. The local vector index is in the same profile. Reopen the original development registration to keep working with the same data. Local installations have separate profiles.

On-device models process the corresponding requests on your PC. With a cloud model, the selected service receives the input to that operation, such as document passages or text to read aloud. External tools receive the arguments shown for the operation. The personal Web companion needs the desktop workspace on your primary PC.

## Project and help

AnythingLLM was created by Timothy Carambat and Mintplex Labs and is distributed under the MIT license. For workspace and document workflows, see the [upstream documentation](https://docs.anythingllm.com/). Report Nimi integration problems in the [fork issue tracker](https://github.com/nimiplatform/anything-llm/issues).
