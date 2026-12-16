use codex_session_core::media::Scanner;

#[test]
fn scan_media_across_every_boundary() {
    let uri = "data:image/png;base64,YWJj";
    let input =
        format!(r#"{{"type":"compacted","payload":{{"images":["{uri}"],"message":"{uri}"}}}}"#);
    for split in 0..=input.len() {
        let mut scanner = Scanner::new(true);
        scanner.push(&input.as_bytes()[..split]).unwrap();
        scanner.push(&input.as_bytes()[split..]).unwrap();
        let result = serde_json::to_value(scanner.finish()).unwrap();
        let images = result["images"].as_array().unwrap();
        assert_eq!(images.len(), 1);
        assert_eq!(images[0]["byteStart"], input.find(uri).unwrap());
        assert_eq!(
            images[0]["binarySha256"],
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(images[0]["snapshot"], true);
    }
}
