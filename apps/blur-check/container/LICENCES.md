# What the image holds

| Model | Version | Licence |
|---|---|---|
| [D-FINE medium, Objects365](https://huggingface.co/ustc-community/dfine-medium-obj365) (finds people) | `f0fa3695` | Apache-2.0 |
| [SigLIP 2 base, 224](https://huggingface.co/google/siglip2-base-patch16-224) (woman or man) | `75de2d55` | Apache-2.0 |
| [SigLIP 2 So400m, 224](https://huggingface.co/google/siglip2-so400m-patch14-224) (the same, when the first is unsure) | `78e40396` | Apache-2.0 |
| [Fairface age](https://huggingface.co/dima806/fairface_age_image_detection) (is she under 10) | `4e02ab80` | Apache-2.0 |
| [YuNet 2023mar](https://huggingface.co/opencv/face_detection_yunet) (finds the face for it) | `3cc26e7f` | MIT |

Changed: saved as ONNX files, picture parts only, and the finder gives people only.

`steps.npz` is ours: two learned steps on top of the SigLIP 2 vectors and the vectors of the descriptions
("a woman in a headscarf" and the like). They were learned from openly licensed clips, listed with their
sources in the wiki page. It holds numbers only, no picture and nothing about a person.
