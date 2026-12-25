export interface SessionWithdrawalRequestDTO {
  session_id: string;
  request_id: string;
  expected_arrival?: number;
}

export interface SessionWithdrawalResponseDTO {
  status: "withdrawn" | "not_found";
}
