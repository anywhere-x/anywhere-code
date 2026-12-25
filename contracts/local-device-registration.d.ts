export interface LocalDeviceRegistrationReadInput {
  connection_id: string;
}

/** Available only through the explicit credential view for an owned remote registration. */
export interface LocalDeviceRegistrationCredentialsDTO {
  connection_id: string;
  engine_url: string;
  product_id: string;
  endpoint: string;
  root_path: string;
  device_token: string;
}
