//! The HTTP boundary. Bydel has no required HTTP dependency: the host app
//! implements [`HttpClient`], or enables the optional `ureq` feature.

use std::fmt;

use serde_json::Value;

/// HTTP methods used by the v1 public API.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Method {
    /// `GET`
    Get,
    /// `POST`
    Post,
}

impl Method {
    /// The method token sent on the wire.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Get => "GET",
            Self::Post => "POST",
        }
    }
}

impl fmt::Display for Method {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

/// A request handed to the host app's HTTP client.
///
/// Its `Debug` output leaves out the body, which can hold an email address and a
/// sign-up token.
#[derive(Clone)]
pub struct HttpRequest {
    /// Method.
    pub method: Method,
    /// Absolute request URL.
    pub url: String,
    /// Request headers, in the order they were added.
    pub headers: Vec<(String, String)>,
    /// Optional UTF-8 request body (JSON for every Bydel endpoint).
    pub body: Option<String>,
}

impl fmt::Debug for HttpRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("HttpRequest")
            .field("method", &self.method)
            .field("url", &self.url)
            .field("headers", &self.headers)
            .finish_non_exhaustive()
    }
}

impl HttpRequest {
    /// Create an empty request.
    pub fn new(method: Method, url: impl Into<String>) -> Self {
        Self {
            method,
            url: url.into(),
            headers: Vec::new(),
            body: None,
        }
    }

    /// Add a header.
    pub fn header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }

    /// Set the request body.
    pub fn body(mut self, body: impl Into<String>) -> Self {
        self.body = Some(body.into());
        self
    }
}

/// A response returned by the host app's HTTP client.
///
/// Its `Debug` output leaves out the body, which can hold a sign-up token.
#[derive(Clone)]
pub struct HttpResponse {
    /// HTTP status code.
    pub status: u16,
    /// Response headers. Header names are matched case-insensitively.
    pub headers: Vec<(String, String)>,
    /// Response body, when there is one.
    pub body: Option<String>,
}

impl fmt::Debug for HttpResponse {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("HttpResponse")
            .field("status", &self.status)
            .field("headers", &self.headers)
            .finish_non_exhaustive()
    }
}

impl HttpResponse {
    /// Look up a header value, ignoring case.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    /// Parse the body as JSON, returning `None` when it is absent or invalid.
    pub fn json(&self) -> Option<Value> {
        self.body
            .as_deref()
            .and_then(|body| serde_json::from_str(body).ok())
    }

    /// Whether the status is in the 2xx range.
    pub fn is_success(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

/// A transport failure (network error, timeout, unsupported URL).
#[derive(Debug, Clone)]
pub struct HttpError {
    message: String,
}

impl HttpError {
    /// Create an error with a human readable message.
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }

    /// The human readable message.
    pub fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for HttpError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for HttpError {}

/// Synchronous HTTP transport implemented by the host application.
///
/// Non-2xx responses are returned as [`HttpResponse`] values, not errors, so the
/// client can apply its permanent/retryable classification. Only transport
/// failures (DNS, connection, timeout) return [`HttpError`].
pub trait HttpClient {
    /// Perform the request.
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, HttpError>;
}

impl HttpClient for std::sync::Arc<dyn HttpClient> {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, HttpError> {
        (**self).execute(request)
    }
}

#[cfg(feature = "ureq")]
mod ureq_client {
    use std::time::Duration;

    use super::{HttpClient, HttpError, HttpRequest, HttpResponse, Method};

    /// Ready-made transport backed by [`ureq`](https://docs.rs/ureq).
    ///
    /// Enable the `ureq` feature to use it:
    ///
    /// ```no_run
    /// # #[cfg(feature = "ureq")] {
    /// let bydel = bydel_client::Bydel::builder()
    ///     .project_url("https://news.example.com")
    ///     .platform("linux")
    ///     .http(bydel_client::UreqClient::new())
    ///     .build();
    /// # let _ = bydel;
    /// # }
    /// ```
    #[derive(Debug, Clone)]
    pub struct UreqClient {
        agent: ureq::Agent,
        /// Follows no redirects: an address and its token go to no other host.
        post_agent: ureq::Agent,
    }

    impl Default for UreqClient {
        fn default() -> Self {
            Self::new()
        }
    }

    impl UreqClient {
        /// A client with a 30 second overall timeout per request.
        pub fn new() -> Self {
            Self::with_timeout(Duration::from_secs(30))
        }

        /// A client with a custom overall timeout per request.
        pub fn with_timeout(timeout: Duration) -> Self {
            let builder = || ureq::AgentBuilder::new().timeout(timeout);
            Self {
                agent: builder().build(),
                post_agent: builder().redirects(0).build(),
            }
        }
    }

    impl HttpClient for UreqClient {
        fn execute(&self, request: HttpRequest) -> Result<HttpResponse, HttpError> {
            let mut pending = match request.method {
                Method::Get => self.agent.get(&request.url),
                Method::Post => self.post_agent.post(&request.url),
            };
            for (name, value) in &request.headers {
                pending = pending.set(name, value);
            }

            let outcome = match request.body.as_deref() {
                Some(body) => pending.send_string(body),
                None => pending.call(),
            };

            match outcome {
                Ok(response) => Ok(convert_response(response)),
                Err(ureq::Error::Status(_, response)) => Ok(convert_response(response)),
                Err(ureq::Error::Transport(error)) => Err(HttpError::new(error.to_string())),
            }
        }
    }

    fn convert_response(response: ureq::Response) -> HttpResponse {
        let status = response.status();
        let headers = response
            .headers_names()
            .into_iter()
            .map(|name| {
                let value = response.header(&name).unwrap_or_default().to_owned();
                (name.to_ascii_lowercase(), value)
            })
            .collect();
        let body = response.into_string().ok();
        HttpResponse {
            status,
            headers,
            body,
        }
    }
}

#[cfg(feature = "ureq")]
pub use ureq_client::UreqClient;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn headers_match_case_insensitively() {
        let response = HttpResponse {
            status: 200,
            headers: vec![("ETag".to_owned(), "\"abc\"".to_owned())],
            body: Some("{\"ok\":true}".to_owned()),
        };
        assert_eq!(response.header("etag"), Some("\"abc\""));
        assert_eq!(response.json().unwrap()["ok"], true);
        assert!(response.is_success());
    }

    #[cfg(feature = "ureq")]
    #[test]
    fn a_post_is_not_redirected() {
        use std::io::{Read, Write};

        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/subscribe", server.local_addr().unwrap());
        let answer = std::thread::spawn(move || {
            let (mut stream, _) = server.accept().unwrap();
            let mut request = Vec::new();
            let mut chunk = [0; 1024];
            while !request.ends_with(b"{}") {
                let read = stream.read(&mut chunk).unwrap();
                assert_ne!(read, 0);
                request.extend_from_slice(&chunk[..read]);
            }
            stream
                .write_all(b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/login\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .unwrap();
        });

        let response = UreqClient::new()
            .execute(HttpRequest {
                method: Method::Post,
                url,
                headers: Vec::new(),
                body: Some("{}".to_owned()),
            })
            .unwrap();
        answer.join().unwrap();
        assert_eq!(response.status, 302);
    }
}
